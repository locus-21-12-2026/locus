import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { artifacts, host, manifest, out, sdk } from "./packages.mjs";

assert.ok(host, "Unsupported build host");
const { main } = manifest(host);
const addon = resolve("crates/locus-napi", main);
assert.equal(createRequire(import.meta.url)(addon).engineInfo().coreVersion, sdk.version);
mkdirSync(out, { recursive: true });
const stage = mkdtempSync("target/native-");
copyFileSync(join("packages/sdk/npm", host, "package.json"), join(stage, "package.json"));
copyFileSync(addon, join(stage, main));
for (const cwd of [stage, "packages/sdk"]) {
  execFileSync("npm", ["pack", "--loglevel=error", "--ignore-scripts", "--pack-destination", "../../target/npm"], {
    cwd, stdio: "inherit", shell: process.platform === "win32",
  });
}
artifacts([host]);
