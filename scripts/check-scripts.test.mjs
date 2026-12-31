import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const checkDocsScript = join(scriptsDir, "check-docs.mjs");
const checkSizeScript = join(scriptsDir, "check-native-size.mjs");

function runScript(scriptPath, args) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: "utf8",
  });
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "locus-script-test-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("check-docs passes on a valid unnumbered docs tree", () => {
  withTempDir((dir) => {
    mkdirSync(join(dir, "docs", "engineering"), { recursive: true });
    writeFileSync(
      join(dir, "README.md"),
      "[Index](docs/INDEX.md)\n[External](https://example.com)\n[Anchor](#top)\n"
    );
    writeFileSync(
      join(dir, "docs", "INDEX.md"),
      "[Spec](engineering/overview.md#details)\n"
    );
    writeFileSync(join(dir, "docs", "engineering", "overview.md"), "# Overview\n");

    const res = runScript(checkDocsScript, ["--root", dir]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /0 broken links, 0 numbered doc filenames/);
  });
});

test("check-docs fails on broken relative links", () => {
  withTempDir((dir) => {
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "docs", "INDEX.md"), "[Missing](does-not-exist.md)\n");

    const res = runScript(checkDocsScript, ["--root", dir]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Broken relative Markdown links/);
    assert.match(res.stderr, /does-not-exist\.md/);
  });
});

test("check-docs fails on numbered filenames under docs/", () => {
  withTempDir((dir) => {
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "docs", "01-intro.md"), "# Intro\n");

    const res = runScript(checkDocsScript, ["--root", dir]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Numbered doc filenames are disallowed/);
    assert.match(res.stderr, /01-intro\.md/);
  });
});

test("check-native-size passes when .node addon is within 8 MiB budget", () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, "locus-napi.test-arch.node"), Buffer.alloc(1024));

    const res = runScript(checkSizeScript, ["--dir", dir]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /\[PASS\]/);
  });
});

test("check-native-size fails when .node addon is missing", () => {
  withTempDir((dir) => {
    const emptyRes = runScript(checkSizeScript, ["--dir", dir]);
    assert.equal(emptyRes.status, 1);
    assert.match(emptyRes.stderr, /No compiled native addon found/);

    const missingRes = runScript(checkSizeScript, ["--dir", join(dir, "missing")]);
    assert.equal(missingRes.status, 1);
    assert.match(missingRes.stderr, /Native addon directory not found/);
  });
});

test("check-native-size fails when .node addon exceeds 8 MiB budget", () => {
  withTempDir((dir) => {
    const oversized = 8 * 1024 * 1024 + 1;
    writeFileSync(join(dir, "locus-napi.test-arch.node"), Buffer.alloc(oversized));

    const res = runScript(checkSizeScript, ["--dir", dir]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /\[FAIL\]/);
    assert.match(res.stderr, /exceeds 8\.00 MiB/);
  });
});
