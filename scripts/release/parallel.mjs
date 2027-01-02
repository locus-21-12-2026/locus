import { spawn } from "node:child_process";
import { once } from "node:events";
import { delimiter, dirname, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { packagedNodes } from "./required.mjs";

export async function run(command, args, env) {
  const child = spawn(command, args, {
    env, stdio: "inherit", shell: process.platform === "win32" && command === "pnpm",
  });
  const [code, signal] = await once(child, "close");
  if (code !== 0) throw new Error(`${command} ${args.join(" ")} failed (${signal ?? code})`);
}

// Let every sibling finish its report before the host collects diagnostics.
export async function parallel(items, execute) {
  const results = await Promise.allSettled(items.map(async item => execute(item)));
  const failures = results.filter(result => result.status === "rejected").map(result => result.reason);
  if (failures.length) throw new AggregateError(failures, "Required checks failed");
}

export async function compatibility(env, execute = run) {
  await parallel(packagedNodes, major => {
    const node = env["LOCUS_NODE_" + major];
    if (!node || !isAbsolute(node)) throw new Error("Missing executable for Node " + major);
    // npm, pnpm and their child processes must resolve the same Node as the probe.
    const path = Object.keys(env).find(key => key.toLowerCase() === "path") ?? "PATH";
    const child = { ...env, [path]: dirname(node) + delimiter + env[path] };
    return execute(node, ["scripts/release/consumer.mjs", "--host-only", "--runtime=" + major], child);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await compatibility(process.env);
}
