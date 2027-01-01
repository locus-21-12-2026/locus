import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createLocus } from "../../sdk/dist/index.js";

const cli = fileURLToPath(new URL("../../cli/dist/index.js", import.meta.url));
const artifacts = fileURLToPath(new URL("../../../target/studio-browser/", import.meta.url));
const embed = texts => texts.map(text => text.includes("rail") ? [1, 0, 0, 0] : [0, 1, 0, 0]);
const button = (page, name) => page.getByRole("button", { name, exact: true });
const visible = (page, text) => page.getByText(text, { exact: true }).waitFor();
const view = (page, name) => page.getByRole("link", { name, exact: true }).click();
const status = (page, text) => page.locator("header [role=status]").filter({ hasText: new RegExp(text) }).waitFor();

async function bounded(label, operation, ms = 30_000) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + " timed out after " + ms + " ms")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("a stalled Studio operation fails with its stage name", async () => {
  await assert.rejects(bounded("download", new Promise(() => {}), 10), /download timed out/);
});

async function studioTest(name, run) {
  const root = await mkdtemp(join(tmpdir(), "locus-browser-"));
  const cleanup = [];
  const errors = [];
  const pages = [];
  const secrets = [];
  // A leaked browser or CLI handle can keep this test worker alive after a timeout.
  const watchdog = setTimeout(() => {
    console.error("Studio", name, "exceeded the three-minute worker limit");
    process.exit(1);
  }, 180_000).unref();
  try {
    const channel = process.env.STUDIO_HEADLESS_SHELL === "true" ? undefined : "chrome";
    console.log("Studio", name, "starting", channel ?? "Chromium headless shell");
    const server = await chromium.launchServer({ channel, host: "127.0.0.1" });
    const chrome = server.process();
    // As in Storybook, release pipes inherited by macOS helpers after Chrome exits.
    chrome.once("exit", () => {
      for (const pipe of chrome.stdio) pipe?.destroy();
    });
    cleanup.push(async () => {
      console.log("Studio", name, "closing Chrome");
      try {
        await bounded("Chrome shutdown", server.close());
      } catch (error) {
        console.error("Studio", name, "forcing Chrome shutdown");
        await bounded("Chrome kill", server.kill(), 5000);
        throw error;
      }
      console.log("Studio", name, "Chrome stopped");
    });
    const browser = await chromium.connect(server.wsEndpoint(), { timeout: 30_000 });
    async function tab(context) {
      const page = await (context ?? await browser.newContext()).newPage();
      page.setDefaultTimeout(6000);
      pages.push(page);
      return page;
    }
    async function fixture(namespace, vectors = false) {
      const cwd = join(root, namespace);
      await mkdir(cwd);
      const key = randomBytes(32);
      secrets.push(key.toString("hex"));
      const embedder = vectors ? { modelId: "browser-fixed", dimensions: 4, embed: async texts => embed(texts) } : undefined;
      if (vectors) await writeFile(join(cwd, "locus.config.ts"),
        `export default { embedder: { modelId: "browser-fixed", dimensions: 4, embed: async ${embed} } };`);
      // The Node test process owns the SDK writer, separate from the CLI reader.
      const db = await createLocus({ path: join(cwd, ".locus"), namespace, encryption: { key }, audit: true, embedder });
      cleanup.push(() => db.close());
      async function start(port = 0, writable = false) {
        const args = [cli, "dev", "--port", String(port)];
        if (writable) args.push("--allow-write");
        const child = spawn(process.execPath, args, {
          cwd, env: { ...process.env, LOCUS_KEY: key.toString("hex") }, stdio: ["ignore", "pipe", "pipe"],
        });
        child.stderr.resume();
        const closed = once(child, "close");
        async function stop() {
          if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
          const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
          try { await closed; } finally { clearTimeout(timer); }
        }
        cleanup.push(stop);
        const lines = createInterface({ input: child.stdout });
        const [line] = await Promise.race([
          once(lines, "line", { signal: AbortSignal.timeout(15000) }),
          closed.then(() => { throw new Error("Studio exited before startup"); }),
        ]);
        assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/\?token=[a-f0-9]{32}$/.test(line));
        const url = new URL(line);
        secrets.push(url.searchParams.get("token"));
        async function connect(page) {
          await page.goto(line);
          await status(page, "Connected");
          assert.ok(page.url() === url.origin + "/", "Bootstrap must clear the token");
          await page.getByRole("cell", { name: namespace, exact: true }).waitFor();
        }
        return { origin: url.origin, port: Number(url.port), connect, stop };
      }
      return { db, start };
    }
    await run({ tab, fixture, root });
  } catch (error) {
    await mkdir(artifacts, { recursive: true });
    for (const [i, page] of pages.entries()) {
      // Only synthetic vaults. Skip bootstrap/error pages and redact user input and payloads.
      if (!/^http:\/\/127\.0\.0\.1:\d+\/(#[a-z]+)?$/.test(page.url())) continue;
      await page.screenshot({ path: join(artifacts, `${name}-${i}.png`),
        mask: [page.locator("input, textarea, pre, img")], timeout: 3000 }).catch(() => {});
    }
    let message = String(error.stack ?? error);
    for (const secret of secrets) message = message.replaceAll(secret, "[redacted]");
    errors.push(new Error(message));
  } finally {
    console.log("Studio", name, "cleaning up fixtures");
    for (const close of cleanup.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    try { await rm(root, { recursive: true, force: true }); } catch (error) { errors.push(error); }
    if (errors.length === 0) clearTimeout(watchdog);
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "Studio test and cleanup errors");
  }
}

test("Studio recovers disconnected tabs and isolates profiles, ports and restarts", () =>
  studioTest("sessions", async ({ tab, fixture }) => {
    const alpha = await fixture("alpha");
    const first = await alpha.start();
    const page = await tab();
    await page.goto(first.origin);
    await status(page, "Disconnected");
    await visible(page, "Session expired. Reopen Studio from the locus dev link.");
    const launch = await tab(page.context());
    await first.connect(launch);
    await button(page, "Retry").click();
    await status(page, "Connected");
    await visible(page, "This vault is empty. Counts will update as your app writes data.");
    const isolated = await tab();
    await isolated.goto(first.origin);
    await status(isolated, "Disconnected");
    await first.connect(isolated);

    const beta = await fixture("beta");
    await beta.db.memory.put("ocean tides");
    const second = await beta.start(0, true);
    const other = await tab(page.context());
    await second.connect(other);
    await status(other, "Write enabled");
    await page.reload();
    await status(page, "Connected");
    await visible(page, "alpha");
    assert.equal(await page.getByText("beta", { exact: true }).count(), 0);

    await first.stop();
    const restarted = await alpha.start(first.port);
    await page.reload();
    await status(page, "Disconnected");
    await restarted.connect(page);
    await isolated.reload();
    await status(isolated, "Disconnected");
    await restarted.connect(isolated);
    await other.reload();
    await status(other, "Connected");
    await visible(other, "beta");
    await view(other, "Search Playground");
    await other.getByRole("searchbox").fill("ocean");
    await visible(other.getByRole("article"), "FTS5 only");
    await view(other, "Table & SQL");
    await other.getByLabel("SQL editor").fill("CREATE TABLE browser_writes(id INTEGER PRIMARY KEY)");
    await button(other, "Run query").click();
    await other.getByText(/rows .* changes/).waitFor();
    assert.deepEqual(await beta.db.sql.query("SELECT * FROM browser_writes"), []);
  }));

test("all five views render SDK data and follow live writes", () =>
  studioTest("views", async ({ tab, fixture, root }) => {
    const { db, start } = await fixture("trips", true);
    await db.memory.put("rail ticket");
    await db.memory.put("boat ticket");
    const session = await db.sessions.create({ title: "Journey" });
    const checkpoint = await db.checkpoints.save(session.id, { step: 1, state: { city: "Paris" } });
    const fork = await db.checkpoints.fork(checkpoint.id, { title: "Alternate" });
    const payload = Buffer.from("large preview " + "x".repeat(140000));
    const large = await db.blobs.put(payload, { mime: "text/plain" });
    for (let i = 0; i < 20; i++) await db.blobs.put(Buffer.from("sample " + i));
    const studio = await start();
    const page = await tab();
    await studio.connect(page);
    await status(page, "Read-only");
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const counts = [];
    for (const table of ["memories", "memory_chunks", "blobs", "sessions"]) {
      const [row] = await db.sql.query(`SELECT COUNT(*) AS n FROM ${table} WHERE deleted_at IS NULL`);
      counts.push(String(row.n));
    }
    assert.deepEqual(await page.locator("dl").first().locator("dd").allTextContents(), counts);
    await page.getByRole("link", { name: "Overview" }).focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    const editor = page.getByLabel("SQL editor");
    await editor.fill("DELETE FROM memories");
    assert.ok(await button(page, "Run query").isDisabled());
    await editor.fill("SELECT content FROM memories WHERE namespace = ? ORDER BY content");
    await page.getByLabel(/Parameters/).fill('["trips"]');
    await button(page, "Run query").click();
    await visible(page, "boat ticket");
    assert.deepEqual(await page.getByRole("cell").allTextContents(), ["boat ticket", "rail ticket"]);
    await page.setViewportSize({ width: 1280, height: 800 });
    await view(page, "Search Playground");
    await page.getByRole("combobox", { name: "Namespace" }).selectOption("trips");
    await page.getByRole("searchbox").fill("rail");
    const hits = await db.memory.search("rail", {
      hybrid: true, dedupeByParent: true, k: 10, rrf: { k: 60, vectorWeight: 0.6, ftsWeight: 0.4 },
    });
    assert.equal(hits.length, 2);
    await visible(page, "2 results");
    const articles = page.getByRole("article");
    for (const [index, hit] of hits.entries()) {
      const article = articles.nth(index);
      await visible(article, hit.id);
      await visible(article, "Final score " + hit.score);
      assert.deepEqual(await article.locator("dd").allTextContents(), [
        `${hit.ftsScore?.rank ?? "—"} / ${hit.ftsScore?.bm25 ?? "—"}`,
        `${hit.vectorScore.rank} / ${hit.vectorScore.distance}`, String(hit.score),
      ]);
    }

    await view(page, "Blobs");
    const ids = page.locator("tbody button");
    await ids.first().waitFor();
    const first = await ids.allTextContents();
    assert.equal(first.length, 20);
    await button(page, "Next").click();
    await ids.nth(1).waitFor({ state: "detached" });
    await ids.first().waitFor();
    const last = await ids.allTextContents();
    assert.deepEqual([...first, ...last].sort(), (await db.blobs.list({ limit: 21 })).map(b => b.blobId).sort());
    if (first.includes(large.blobId)) await button(page, "Previous").click();
    await button(page, large.blobId).click();
    await visible(page, "Showing the first 128 KiB.");
    assert.ok((await page.locator("pre").textContent()).startsWith("large preview"));
    console.log("Studio views requesting blob download");
    const [download] = await Promise.all([
      // The blob link starts a download. Wait for that event instead of a page navigation.
      page.waitForEvent("download", { timeout: 30_000 }),
      page.getByRole("link", { name: "Download original" }).click({ noWaitAfter: true }),
    ]);
    console.log("Studio views received download event");
    const file = join(root, "downloaded-blob");
    await bounded("Blob download completion", download.saveAs(file));
    assert.ok(payload.equals(await readFile(file)));
    console.log("Studio views verified downloaded bytes");

    await view(page, "Sessions & Audit");
    await page.getByText(fork.session.id, { exact: true }).click();
    await visible(page, fork.checkpoint.id);
    await button(page, "Parent · " + checkpoint.id).click();
    await visible(page, checkpoint.id);
    await page.locator("pre").filter({ hasText: "Paris" }).waitFor();
    await visible(page, "Live");
    const live = await db.memory.put("new arrival");
    const entry = page.locator("details").filter({ hasText: live.id });
    await entry.locator("summary").click();
    await entry.locator("pre").filter({ hasText: "memory.put" }).waitFor();
    await view(page, "Overview");
    await button(page, "Refresh").click();
    await visible(page.locator("dl").first().locator("div").filter({ hasText: "Memories" }), "3");

    // Hold the real API response to observe loading without timing assumptions.
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route("**/api/overview", async route => { await gate; await route.continue(); });
    try {
      await page.reload();
      await visible(page, "Loading vault…");
    } finally {
      release();
    }
    await status(page, "Connected");
  }));
