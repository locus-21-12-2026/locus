import assert from "node:assert/strict";
import { test } from "node:test";
import { lockedPackages, scan, violations } from "./check-advisories.mjs";

const source = "registry+https://github.com/rust-lang/crates.io-index";
const packages = lockedPackages([
  { name: "local", version: "0.1.0" },
  { name: "sqlite-vec", version: "0.1.9", source },
], { packages: {
  "lodash@4.17.20": { resolution: { integrity: "fixture" } },
  "@scope/tool@1.0.0": { resolution: { integrity: "fixture" } },
} });
const policy = { native: { "sqlite-vec": "0.1.9" }, exceptions: [] };
const id = "GHSA-29mw-wpgm-hmr9";
const vulnerable = { vulns: [{ id }] };
const rust = { vulns: [{ id: "RUSTSEC-2020-0071" }] };
const respond = results => async () => Response.json({ results });
const finding = { ecosystem: "npm", name: "lodash", version: "4.17.20", id };
const exception = { ...finding, owner: "SDK maintainer", reason: "fixture", expires: "2027-02-01" };

test("scan includes registry crates and scoped npm dependencies, excluding local workspaces", async () => {
  assert.deepEqual(packages.map(q => [q.package.ecosystem, q.package.name, q.version]), [
    ["crates.io", "sqlite-vec", "0.1.9"], ["npm", "lodash", "4.17.20"], ["npm", "@scope/tool", "1.0.0"],
  ]);
  const findings = await scan(packages, respond([vulnerable, rust, {}, vulnerable, {}]));
  assert.deepEqual(findings, [finding]);
  assert.deepEqual(violations(packages, findings, policy), ["npm lodash@4.17.20 " + id]);
  assert.deepEqual(await scan(packages, respond([vulnerable, rust, {}, {}, {}])), []);
});

test("exceptions cover one advisory, ecosystem, package and version until midnight UTC", () => {
  const waived = { ...policy, exceptions: [exception] };
  const check = item => violations(packages, [item], waived, "2027-01-31");
  assert.deepEqual(check(finding), []);
  for (const key of Object.keys(finding)) assert.equal(check({ ...finding, [key]: "different" }).length, 1);
  assert.throws(() => violations(packages, [], waived, exception.expires), /expired/);
  for (const expires of ["", "2027-02-30"]) {
    assert.throws(() => violations(packages, [], { ...policy, exceptions: [{ ...exception, expires }] }), /Invalid/);
  }
});

test("unavailable, empty, truncated and malformed advisory data block the scan", async () => {
  await assert.rejects(scan(packages, async () => new Response(null, { status: 503 })), /unavailable/);
  await assert.rejects(scan(packages, async () => { throw new Error("offline"); }), /offline/);
  for (const results of [[{}, rust, {}, {}, {}], [vulnerable, {}, {}, {}, {}], [vulnerable], [vulnerable, rust, {}, {}, { next_page_token: "more" }],
    [vulnerable, rust, {}, {}, { vulns: [{}] }], [vulnerable, rust, {}, {}, { error: "timeout" }]]) {
    await assert.rejects(scan(packages, respond(results)), /OSV|advisory/);
  }
});

test("changed, removed or duplicated native dependencies require review", () => {
  const changed = { ...packages[0], version: "1.0.0" };
  for (const inventory of [[changed], packages.slice(1), [...packages, changed]]) {
    assert.deepEqual(violations(inventory, [], policy), ["Review bundled sources for sqlite-vec"]);
  }
});

test("each batch checks both ecosystems and preserves the last package's identity", async () => {
  const inventory = [...Array(500).fill(packages[1]), packages[0]];
  const findings = await scan(inventory, async (_, { body }) => {
    const { queries } = JSON.parse(body);
    assert.deepEqual(queries.slice(0, 2).map(q => q.package.name), ["lodash", "time"]);
    assert.ok(queries.length <= 502);
    return Response.json({ results: [vulnerable, rust,
      ...queries.slice(2).map(q => q.package.name === "sqlite-vec" ? rust : {})] });
  });
  assert.deepEqual(findings, [{ ecosystem: "crates.io", name: "sqlite-vec", version: "0.1.9", id: rust.vulns[0].id }]);
});
