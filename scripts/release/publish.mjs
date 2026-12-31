import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { packages } from "./qualify.mjs";

const sdk = packages.pop();
const registry = "https://registry.npmjs.org";

function publish({ path }) {
  execFileSync("npm", ["publish", path, "--access=public", "--ignore-scripts", "--registry=" + registry],
    { stdio: "inherit", shell: process.platform === "win32" });
}

async function available({ pkg, integrity }) {
  const response = await fetch(`${registry}/${encodeURIComponent(pkg.name)}/${pkg.version}`);
  if (response.status === 404) return false;
  assert.ok(response.ok, `Unable to verify ${pkg.name}: ${response.status}`);
  const metadata = await response.json();
  assert.equal(metadata.version, pkg.version);
  assert.equal(metadata.dist.integrity, integrity, `Registry conflict for ${pkg.name}`);
  return true;
}

// Allow a retry after a partial publish only for byte-identical native packages.
for (const artifact of packages) {
  if (!await available(artifact)) publish(artifact);
}
for (const artifact of packages) {
  assert.ok(await available(artifact), `${artifact.pkg.name} unavailable, withholding SDK`);
}
publish(sdk);
