import { runModel } from "./client.mjs";

const [, , optIn, mode, model, weights, kv, overhead] = process.argv;
if (optIn !== "--live" || !model || !overhead) {
  throw new Error("Usage: pnpm test:local-model --live generate|embed model:tag weightsMiB kvMiB overheadMiB");
}
const controller = new AbortController();
for (const name of ["SIGINT", "SIGTERM"]) {
  process.once(name, () => controller.abort(new Error(name)));
}
try {
  const { report, deferred } = await runModel({
    mode, model, input: "Name one primary color.", weightsMiB: Number(weights),
    kvMiB: Number(kv), overheadMiB: Number(overhead),
  }, { signal: controller.signal });
  console.log(JSON.stringify({ report, deferred }));
  if (deferred) process.exitCode = 2;
} catch (error) {
  console.error(JSON.stringify({ failure: error.message, report: error.report }));
  process.exitCode = 1;
}
