import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { required } from "./release/required.mjs";

// Keep discovery independent of workspace packages, browser tooling and build output.
const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const scripts = dir => JSON.parse(read(dir + "package.json")).scripts;
const root = scripts("");
const studio = scripts("packages/studio/");
const suites = [
  ["test:acceptance", "", root["test:acceptance"]],
  ["test:scripts", "", root["test:scripts"]],
  ["check:coverage", "", root["check:coverage"]],
  ["test:studio", "", root["test:studio"]],
  ["test:sdk", "packages/sdk/", scripts("packages/sdk/").test],
  ["--filter @locus/cli test", "packages/cli/", scripts("packages/cli/").test],
  ["--filter @locus/studio test:browser", "packages/studio/", studio["test:browser"]],
];

function matcher(step, dir, command) {
  // Accept the simple relative patterns used by the Node suites. Unknown
  // syntax needs an explicit review instead of assuming recursive discovery.
  const pattern = /^node --test ([\w/-]+\/(?:\*|[\w-]+)\.test\.mjs)$/.exec(command)?.[1];
  assert.ok(pattern, "Review test discovery for " + step + " (" + command + ")");
  const path = dir + pattern;
  if (!path.endsWith("/*.test.mjs")) return file => file === path;
  const prefix = path.slice(0, path.indexOf("*"));
  return file => file.startsWith(prefix) && /^[^./][^/]*\.test\.mjs$/.test(file.slice(prefix.length));
}

function check(files, steps, commands) {
  const pending = new Set(files.filter(file => /(?:^|[./_-])(?:test|spec)\.[cm]?[jt]sx?$/i.test(file)));
  for (const [step, dir, command] of commands) {
    assert.ok(steps.includes(step), "Missing release step " + step);
    const matches = [...pending].filter(matcher(step, dir, command));
    assert.ok(matches.length, "No tests discovered for " + step);
    for (const file of matches) pending.delete(file);
  }
  assert.equal(pending.size, 0, "No suite selects these tests. Move them or register their runner:\n" +
    [...pending].join("\n"));
}

test("every tracked JS/TS test belongs to a required suite", () => {
  const files = execFileSync("git", ["ls-files", "--full-name", "-z", "--", ":/"], { encoding: "utf8" }).split("\0");
  assert.equal(root["test:sdk"], "pnpm --filter @locus/sdk test");
  assert.ok(required.includes("--filter @locus/studio test:stories"));
  assert.match(studio["test:stories"], /vitest run --config stories\/vitest\.config\.mjs$/);
  const config = read("packages/studio/stories/vitest.config.mjs");
  assert.match(config, /include:\s*\["stories\/\*\.test\.mjs"\]/);
  const local = files.filter(file => /^packages\/studio\/stories\/[^./][^/]*\.test\.mjs$/.test(file));
  assert.ok(local.length, "No Storybook tests");
  check(files.filter(file => !local.includes(file)), required, suites);
});

test("nested, hidden and unregistered test files fail with their paths", () => {
  const commands = [["unit", "", "node --test test/*.test.mjs"]];
  const valid = ["test/valid.test.mjs", "test/helpers.mjs", "example.ts"];
  check(valid, ["unit"], commands);
  for (const path of ["test/nested/new.test.mjs", "test/.hidden.test.mjs", "example.spec.tsx",
    "test/new.test.cjs", "tests/foo.test.js", "other/test.mts"]) {
    assert.throws(() => check([...valid, path], ["unit"], commands), error => error.message.includes(path));
  }
});

test("removed steps, empty suites and unsupported commands fail closed", () => {
  const commands = [["unit", "", "node --test test/*.test.mjs"]];
  assert.throws(() => check([], [], commands), /Missing release step unit/);
  assert.throws(() => check([], ["unit"], commands), /No tests discovered for unit/);
  assert.throws(() => matcher("unit", "", "echo test/*.test.mjs"), /Review test discovery/);
});
