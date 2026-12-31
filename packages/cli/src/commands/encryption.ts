import { existsSync } from "node:fs";
import { join } from "node:path";
import { LocusError, openReadOnlyLocus, type EncryptionConfig } from "@locus/sdk";
import { resolveVaultKey } from "../key.js";

export function shouldPrompt(error: unknown, interactive: boolean): boolean {
  return interactive && error instanceof LocusError && error.code === "ENCRYPTION_KEY_INVALID";
}

export async function encryptionFor(path: string, noEncryption: boolean, creating: boolean): Promise<EncryptionConfig> {
  if (!noEncryption && process.env.LOCUS_KEY === undefined && process.platform === "darwin") {
    // Only init may create a key. Probe existing vaults without exposing key bytes.
    if (creating && !existsSync(join(path, "vault.db"))) return "keychain";
    try {
      const probe = await openReadOnlyLocus({ path, encryption: "keychain" });
      await probe.close();
      return "keychain";
    } catch (error) {
      if (!shouldPrompt(error, !!process.stdin.isTTY)) throw error;
    }
  }
  const key = await resolveVaultKey({ path, noEncryption });
  return key === "none" ? key : { key };
}
