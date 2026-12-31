import { readFileSync, writeFileSync } from "node:fs";
import { createLocus } from "@locus/sdk";

// Only the explicit live worker receives a provider credential.
if (process.argv[2] !== "--openai-live" || !process.env.OPENAI_API_KEY) throw new Error("Missing live opt-in or key");
const { lookup } = await import(process.argv[3]);
const db = await createLocus({ path: "live-vault", encryption: { key: readFileSync("key") } });
try {
  const result = await lookup(db, fetch, process.env.OPENAI_API_KEY);
  writeFileSync("live.json", JSON.stringify({ status: "passed", ...result }));
} catch {
  // Do not print provider errors, request data or headers.
  process.exitCode = 1;
} finally {
  await db.close();
}
