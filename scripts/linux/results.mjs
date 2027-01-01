// Copy only known JSON reports out of the disposable workspace.
import { existsSync, readFileSync } from "node:fs";

const reports = {};
for (const name of ["msrv", "qualification", "stress-release", "node24", "node20", "node22", "node26"]) {
  const path = "target/" + name + ".json";
  if (existsSync(path)) reports[name] = JSON.parse(readFileSync(path));
}
console.log(JSON.stringify(reports));
