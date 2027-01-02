import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hosts } from "./required.mjs";

export const targets = Object.values(hosts).map(host => host.target);
export const sdk = JSON.parse(readFileSync(new URL("../../packages/sdk/package.json", import.meta.url)));
export const host = targets.find(target => target.startsWith(`${process.platform}-${process.arch}`));
export const out = "target/npm";

export function manifest(target) {
  const [os, cpu] = target.split("-");
  const main = `locus-napi.${target}.node`;
  return {
    name: `@locus/core-${target}`, version: sdk.version, main, files: [main],
    os: [os], cpu: [cpu], ...(os === "linux" && { libc: ["glibc"] }),
  };
}

export function validate(pkg, files, target) {
  if (target) {
    assert.deepEqual(pkg, manifest(target), `Invalid manifest for ${target}@${sdk.version}`);
    assert.deepEqual(files.sort(), ["package/" + pkg.main, "package/package.json"]);
  } else {
    assert.deepEqual(pkg, sdk);
    for (const group of [pkg.dependencies, pkg.peerDependencies, pkg.bundledDependencies]) {
      assert.equal(Object.keys(group ?? {}).length, 0, "Unexpected SDK runtime dependency");
    }
    assert.deepEqual(pkg.optionalDependencies,
      Object.fromEntries(targets.map(t => [manifest(t).name, sdk.version])));
    assert.ok(files.includes("package/dist/index.js") && files.includes("package/dist/index.d.ts"));
    for (const file of files) {
      assert.match(file, /^package\/(package\.json|dist\/.+\.(js|d\.ts)(\.map)?)$/);
      assert.doesNotMatch(file, /\/(cli|studio)(\/|\.)/);
    }
  }
}

// Inspect the actual archives, including when downloaded from other CI runners.
export function artifacts(required = targets) {
  return [...required, null].map(target => {
    const { name, version } = target ? manifest(target) : sdk;
    const path = join(out, `${name.slice(1).replace("/", "-")}-${version}.tgz`);
    const tar = (flag, ...args) => execFileSync("tar", [flag, path, ...args], { maxBuffer: 9 * 1024 ** 2 });
    const pkg = JSON.parse(tar("-xOf", "package/package.json"));
    validate(pkg, tar("-tf").toString().trim().split(/\r?\n/), target);
    let addonBytes;
    if (target) {
      addonBytes = tar("-xOf", "package/" + pkg.main).length;
      assert.ok(addonBytes > 0 && addonBytes <= 8 * 1024 ** 2, `Invalid addon size: ${addonBytes}`);
      console.log(name, version, addonBytes, "bytes");
    }
    const bytes = readFileSync(path);
    const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
    return { pkg, path, bytes, integrity, addonBytes };
  });
}
