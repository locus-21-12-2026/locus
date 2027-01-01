import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { required } from "../release/required.mjs";
import { checks } from "../release/evidence.mjs";

// Render only known labels and statuses. Never post test logs or fixture data.
export function summary(reports, sha, success, suite = "all") {
  if (!["all", "linux", "msrv"].includes(suite)) throw new Error("Unknown Linux suite");
  const producer = reports.qualification;
  const archives = producer?.artifacts ?? reports.node24?.artifacts;
  const rows = [];
  if (suite !== "linux") {
    const msrv = reports.msrv;
    const version = /^\d+\.\d+\.\d+$/.test(msrv?.version) ? msrv.version : null;
    const passed = msrv?.commit === sha && version !== null && msrv.status === "passed";
    const status = !msrv ? "Skipped" : passed ? "Passed" : "Failed";
    rows.push(`| Linux x64 · emulated | — | Minimum Rust | ${status} | ${version ? "Rust " + version : "No valid report"} |`);
    success &&= passed;
  }
  function add(major, label, valid, entries, keys, field) {
    const passed = keys.filter(key => entries?.some(item => item[field] === key && item.status === "passed"));
    const complete = valid && passed.length === keys.length && entries.length === keys.length;
    const status = !entries ? "Skipped" : complete ? "Passed" : "Failed";
    const missing = keys.find(key => !passed.includes(key));
    const reason = !entries ? "No report" : missing ? "Incomplete check · " + missing :
      !complete ? "Report mismatch" : "";
    const count = passed.length + "/" + keys.length + (field === "command" ? " stages" : " checks");
    rows.push(`| Linux x64 · emulated | ${major} | ${label} | ${status} | ${count}${reason ? " · " + reason : ""} |`);
    success &&= complete;
  }
  if (suite !== "msrv") {
    add(24, "Full suite", producer?.commit === sha && producer.target === "linux-x64" &&
      producer.node.startsWith("v24.") && producer.artifacts?.length === 2,
      producer?.steps, required, "command");
    for (const major of [20, 22, 24, 26]) {
      const report = reports["node" + major];
      add(major, "Packaged SDK", report?.commit === sha &&
        report.target === "linux-x64-gnu" && report.scope === "host" && report.node.startsWith("v" + major + ".") &&
        archives?.length === 2 && isDeepStrictEqual(report.artifacts, archives), report?.checks, checks, "name");
    }
  }
  return { success, text: [
    "### Local Linux x64 · " + (success ? "Passed" : "Failed"),
    "", "Commit `" + sha + "` · OrbStack on Apple Silicon · emulated glibc x64 · Chromium",
    "", "| Environment | Node.js | Suite | Result | Evidence |", "| --- | --- | --- | --- | --- |", ...rows,
    "", "Local evidence only. Native release qualification remains separate.",
  ].join("\n") };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = summary(JSON.parse(readFileSync(0)), process.argv[2], process.argv[3] === "0", process.argv[4]);
  console.log(result.text);
  if (!result.success) process.exitCode = 1;
}
