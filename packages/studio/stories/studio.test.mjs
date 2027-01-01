import { afterAll, beforeAll, expect, test } from "vitest";
import { preview } from "vite";
import { chromium } from "playwright-core";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";

const root = "../../target/storybook";
const baselines = "stories/baselines";
const failures = "../../target/studio-diffs";
const axe = createRequire(import.meta.url).resolve("axe-core/axe.min.js");
const pixels = process.env.STUDIO_PIXELS;
let server, browserServer, browser, origin;

beforeAll(async () => {
  server = await preview({ configFile: false, build: { outDir: root }, preview: { host: "127.0.0.1", port: 0 } });
  origin = server.resolvedUrls.local[0];
  const channel = pixels || process.env.STUDIO_HEADLESS_SHELL === "true" ? undefined : "chrome";
  browserServer = await chromium.launchServer({ channel, host: "127.0.0.1" });
  // Chrome helpers can inherit pipes on macOS. Playwright waits for the
  // child's close event, which follows exit only once every pipe closes.
  const chrome = browserServer.process();
  chrome.once("exit", () => {
    for (const pipe of chrome.stdio) pipe?.destroy();
  });
  browser = await chromium.connect(browserServer.wsEndpoint());
  if (pixels) {
    expect(["compare", "update"]).toContain(pixels);
    expect(process.platform + "-" + process.arch).toBe("linux-x64");
    expect(browser.version()).toBe("143.0.7499.4");
    console.log("Studio pixels:", pixels, browser.version());
  }
});

afterAll(async () => {
  try {
    await browserServer?.close();
    console.log("Storybook Chrome stopped");
  } finally {
    const closed = server?.close();
    server?.httpServer.closeAllConnections();
    await closed;
    console.log("Storybook preview stopped");
  }
}, 45000);

function compare(reference, actual, name, directory = failures) {
  const expected = PNG.sync.read(reference);
  const image = PNG.sync.read(actual);
  const { width, height } = expected;
  let reason = `expected ${width}×${height}, received ${image.width}×${image.height}`;
  if (image.width === width && image.height === height) {
    const diff = new PNG({ width, height });
    const changed = pixelmatch(expected.data, image.data, diff.data, width, height, { threshold: 0.1 });
    if (!changed) return;
    reason = changed + " pixels changed";
    mkdirSync(directory, { recursive: true });
    writeFileSync(directory + "/" + name + "-diff.png", PNG.sync.write(diff));
  }
  mkdirSync(directory, { recursive: true });
  writeFileSync(directory + "/" + name + "-actual.png", actual);
  throw new Error("Visual change in " + name + " (" + reason + "). Review " + directory);
}

const stories = {
  "resource-thresholds": "125%",
  empty: "No resource budgets configured.",
  loading: "Loading vault…",
  unavailable: "Retry",
  "wide-table": "Results",
  "missing-embeddings": "Atlas itinerary",
  "blob-preview": /"project": "Atlas"/,
  "disconnected-fork": "Parent · flights",
};

async function interact(page, story) {
  const button = name => page.getByRole("button", { name, exact: true });
  const press = async name => button(name).press("Enter");
  switch (story) {
    case "resource-thresholds": {
      const meters = page.getByRole("meter");
      expect(await meters.evaluateAll(items => items.map(item => item.getAttribute("aria-valuenow")))).toEqual(["89", "90", "100"]);
      expect(await meters.last().getAttribute("aria-valuetext")).toBe("125% used");
      const colors = await meters.locator("div").evaluateAll(items => items.map(item => getComputedStyle(item).backgroundColor));
      expect(colors[0]).not.toBe(colors[1]);
      expect(colors[1]).toBe(colors[2]);
      break;
    }
    case "unavailable":
      await page.keyboard.press("Tab");
      expect(await button("Retry").evaluate(node => node === document.activeElement)).toBe(true);
      await page.keyboard.press("Enter");
      await page.getByText("Resource budgets").waitFor();
      break;
    case "wide-table":
      expect(await page.getByRole("table").evaluate(node => node.scrollWidth > node.parentElement.clientWidth)).toBe(true);
      const region = page.getByRole("region", { name: "Query results" });
      await region.press("ArrowRight");
      await expect.poll(() => region.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
      await press("JSON");
      await region.locator("pre").waitFor();
      await page.getByLabel("SQL editor").fill("DROP TABLE memories");
      expect(await button("Run query").isDisabled()).toBe(true);
      break;
    case "missing-embeddings":
      await page.locator("article").getByText("FTS5 only").waitFor();
      expect(await page.locator("article").innerText()).toContain("— / —");
      await page.getByRole("combobox", { name: "Mode" }).selectOption("vectorOnly");
      await page.getByText("No matching memories.").waitFor();
      break;
    case "blob-preview":
      await press("notes.txt");
      await page.getByText("Compare train and flight times.").waitFor();
      await press("Close");
      expect(await page.getByRole("link").count()).toBe(0);
      break;
    case "disconnected-fork":
      await press("Parent · flights");
      await page.getByRole("heading", { name: "flights" }).waitFor();
      await press("Pause");
      await page.getByText("Paused").waitFor();
      await press("Resume");
      await page.getByText(/Audit stream interrupted/).waitFor();
  }
}

test("every built story has a visual and accessibility check", () => {
  const { entries } = JSON.parse(readFileSync(root + "/index.json"));
  expect(Object.keys(entries).sort()).toEqual(Object.keys(stories).map(name => "studio--" + name).sort());
});

for (const width of [390, 1440]) {
  for (const [story, ready] of Object.entries(stories)) {
    const name = story + "-" + width;
    test(name, async () => {
      const page = await browser.newPage({ viewport: { width, height: 850 }, timezoneId: "UTC", locale: "en-US" });
      const errors = [];
      page.setDefaultTimeout(4000);
      page.on("pageerror", error => errors.push(error.message));
      await page.route("**/*", route => {
        const url = route.request().url();
        if (url.startsWith(origin) && !url.startsWith(origin + "api/")) return route.continue();
        errors.push("Unexpected network request");
        return route.abort();
      });
      try {
        await page.goto(origin + "iframe.html?viewMode=story&id=studio--" + story);
        const main = page.getByRole("main");
        await main.getByText(ready, { exact: true }).waitFor();
        await page.evaluate(() => document.fonts.ready);
        // Exclude the query stopwatch only. Keep the row count visible.
        if (story === "wide-table") await main.getByText(/rows ·/).evaluate(node => {
          node.textContent = node.textContent.replace(/[\d.]+ ms/, "0.0 ms");
        });
        await page.addScriptTag({ path: axe });
        const violations = await page.evaluate(async () => {
          const result = await window.axe.run(document.querySelector("main"), {
            runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"],
          });
          return result.violations.map(v => [v.id, v.nodes.map(n => n.target)]);
        });
        expect(violations).toEqual([]);
        expect(await main.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
        const capture = () => main.screenshot({ animations: "disabled", caret: "hide" });
        const actual = await capture();
        const path = baselines + "/" + name + ".png";
        if (pixels === "update") writeFileSync(path, actual);
        else if (pixels === "compare") compare(readFileSync(path), actual, name);
        else {
          const reference = PNG.sync.read(readFileSync(path));
          expect(PNG.sync.read(actual).width).toBe(reference.width);
        }
        if (name === "resource-thresholds-390") {
          // Exercise the same comparison against the approved PNG in the pinned run.
          const reference = pixels === "compare" ? readFileSync(path) : actual;
          await main.evaluate(node => { node.style.background = "white"; });
          const changed = await capture();
          expect(() => compare(reference, changed, name, "../../target/studio-control")).toThrow(/pixels changed/);
          await main.evaluate(node => { node.style.removeProperty("background"); });
        }
        await interact(page, story);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    });
  }
}
