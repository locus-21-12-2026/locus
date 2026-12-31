import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

interface KeyOptions {
  path: string;
  noEncryption?: boolean;
  env?: NodeJS.ProcessEnv;
  lookupKey?: (path: string, options: { create: false }) => Promise<Uint8Array | null | undefined>;
  isTTY?: boolean;
  prompt?: () => Promise<string>;
}

function decode(value: string, source: string) {
  if (!/^[a-fA-F0-9]{64}$/.test(value)) throw new Error(`${source} must contain 64 hex characters`);
  return Uint8Array.from(Buffer.from(value, "hex"));
}

async function hiddenPrompt() {
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const rl = createInterface({ input: process.stdin, output: muted, terminal: true, historySize: 0 });
  const abort = new AbortController();
  rl.once("SIGINT", () => abort.abort());
  rl.once("close", () => abort.abort());
  try {
    process.stderr.write("Vault key (64 hex characters): ");
    return await rl.question("", { signal: abort.signal });
  } finally {
    rl.close();
    process.stderr.write("\n");
  }
}

export async function resolveVaultKey(options: KeyOptions): Promise<"none" | Uint8Array> {
  if (options.noEncryption) return "none";
  const { LOCUS_KEY } = options.env ?? process.env;
  if (LOCUS_KEY !== undefined) return decode(LOCUS_KEY, "LOCUS_KEY");

  const key = await options.lookupKey?.(options.path, { create: false });
  if (key != null) {
    if (key.length !== 32) throw new Error("Keychain key must contain 32 bytes");
    return key;
  }
  if (!(options.isTTY ?? process.stdin.isTTY)) {
    throw new Error("Set LOCUS_KEY or run in an interactive terminal to unlock the vault");
  }
  return decode(await (options.prompt ?? hiddenPrompt)(), "Vault key");
}
