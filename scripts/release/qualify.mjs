import { readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { inventory, verifyMatrix, verifyProducer } from "./evidence.mjs";
import { artifacts } from "./packages.mjs";

export const packages = artifacts();
const reports = readdirSync("target/reports").map(dir =>
  JSON.parse(readFileSync(`target/reports/${dir}/consumer-report.json`)));
const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
verifyProducer(JSON.parse(readFileSync("target/qualification.json")), commit, inventory(packages));
verifyMatrix(reports, commit, inventory(packages));
for (const { pkg, integrity, bytes } of packages) {
  console.log(pkg.name, pkg.version, bytes.length, "archive bytes", integrity);
}
console.log("Verified", reports.length, "consumer reports for", commit);
