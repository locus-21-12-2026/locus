import { pathToFileURL } from "node:url";
import { hosts } from "./release/required.mjs";

export function verifyHosts({ result, outputs = {} }, quick) {
  const failures = [];
  if (quick !== "success") failures.push("early diagnostics: " + (quick || "missing"));
  // The job can still fail after the platform step (for example during cleanup).
  if (result !== "success") failures.push("host matrix: " + (result || "missing"));
  for (const runner of Object.keys(hosts)) {
    const status = outputs[runner];
    if (status !== "success") failures.push(runner + ": " + (status || "missing"));
  }
  if (failures.length) throw new Error(failures.join("\n"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  verifyHosts(JSON.parse(process.env.HOST_RESULTS), process.env.QUICK_RESULT);
}
