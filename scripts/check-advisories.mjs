import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";

const query = (ecosystem, name, version) => ({ package: { ecosystem, name }, version });
const controls = [
  { query: query("npm", "lodash", "4.17.20"), id: "GHSA-29mw-wpgm-hmr9" },
  { query: query("crates.io", "time", "0.1.43"), id: "RUSTSEC-2020-0071" },
];
const read = path => readFileSync(path, "utf8");

export function lockedPackages(cargo, pnpm) {
  const crates = cargo.filter(pkg => pkg.source).map(({ name, version, source }) => {
    if (source !== "registry+https://github.com/rust-lang/crates.io-index") {
      throw new Error("Unsupported Cargo source for " + name);
    }
    return query("crates.io", name, version);
  });
  const modules = Object.entries(pnpm.packages).map(([key, entry]) => {
    const match = /^(@?[^@]+)@(\d+\.\d+\.\d+[^()]*)$/.exec(key);
    if (!match || !entry.resolution?.integrity || entry.resolution.tarball) {
      throw new Error("Unsupported pnpm source for " + key);
    }
    return query("npm", match[1], match[2]);
  });
  if (!crates.length || !modules.length) throw new Error("Empty dependency inventory");
  return [...crates, ...modules];
}

export async function scan(packages, request = fetch) {
  const findings = [];
  for (let start = 0; start < packages.length; start += 500) {
    const queries = [...controls.map(control => control.query), ...packages.slice(start, start + 500)];
    const response = await request("https://api.osv.dev/v1/querybatch", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ queries }), signal: AbortSignal.timeout(60000),
    });
    if (!response.ok) throw new Error("OSV unavailable: HTTP " + response.status);
    const { results } = await response.json();
    if (!Array.isArray(results) || results.length !== queries.length ||
        controls.some(({ id }, i) => !results[i]?.vulns?.some(v => v.id === id))) {
      throw new Error("Incomplete OSV response or missing control advisory");
    }
    for (const [i, result] of results.entries()) {
      // OSV returns {} for a clean version. Never accept a partial page as complete.
      if (!result || Array.isArray(result) || typeof result !== "object" ||
          Object.keys(result).some(key => key !== "vulns") ||
          ("vulns" in result && !Array.isArray(result.vulns))) {
        throw new Error("Invalid or truncated OSV result");
      }
      for (const { id } of result.vulns ?? []) {
        if (typeof id !== "string" || !/^[\w.-]+$/.test(id)) throw new Error("Invalid advisory ID");
        if (i >= controls.length) findings.push({ ...queries[i].package, version: queries[i].version, id });
      }
    }
  }
  return findings;
}

export function violations(packages, findings, { native, exceptions }, today = new Date().toISOString().slice(0, 10)) {
  const failures = [];
  for (const [name, version] of Object.entries(native)) {
    const locked = packages.filter(q => q.package.ecosystem === "crates.io" && q.package.name === name);
    if (locked.length !== 1 || locked[0].version !== version) failures.push("Review bundled sources for " + name);
  }
  if (!Array.isArray(exceptions)) throw new Error("Invalid exceptions");
  for (const entry of exceptions) {
    const { ecosystem, name, version, id, owner, reason, expires } = entry;
    if (![ecosystem, name, version, id, owner, reason, expires].every(s => typeof s === "string" && s.trim()) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(expires) || !Number.isFinite(Date.parse(expires)) ||
        new Date(expires).toISOString().slice(0, 10) !== expires || expires <= today) {
      throw new Error("Invalid or expired exception for " + id);
    }
  }
  for (const finding of findings) {
    const { ecosystem, name, version, id } = finding;
    const waiver = exceptions.find(entry => Object.keys(finding).every(key => finding[key] === entry[key]));
    const message = ecosystem + " " + name + "@" + version + " " + id;
    if (waiver) console.log("Excepted until " + waiver.expires + ": " + message);
    else failures.push(message);
  }
  return failures;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cargo = JSON.parse(execFileSync("python3", ["-c",
    'import json, tomllib; print(json.dumps(tomllib.load(open("Cargo.lock", "rb"))["package"]))',
  ], { encoding: "utf8" }));
  const packages = lockedPackages(cargo, parse(read("pnpm-lock.yaml")));
  const findings = await scan(packages);
  console.log("Checked " + packages.length + " locked package versions against OSV");
  const failures = violations(packages, findings, JSON.parse(read("scripts/advisory-policy.json")));
  if (failures.length) {
    console.error(failures.join("\n"));
    process.exitCode = 1;
  }
}
