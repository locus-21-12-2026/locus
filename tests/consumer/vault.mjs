// Runs from an installed SDK in a temporary consumer directory.
import assert from "node:assert/strict";
import { assertBehavior } from "./behavior.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { createLocus, LocusError, openReadOnlyLocus } from "@locus/sdk";

const key = readFileSync("key");
const content = "LOC54-private-content-1847";
const metadata = "LOC54-private-metadata-8051";
const path = "encrypted";
const file = join(path, "vault.db");
const config = { path, encryption: { key } };
const invalid = { name: "LocusError", code: "ENCRYPTION_KEY_INVALID" };

function scan(bytes) {
  for (const marker of [content, metadata, key, key.toString("hex")]) {
    assert.ok(!bytes.includes(marker), "Sensitive marker in vault files or output");
  }
}

function inspect(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const name = join(dir, entry.name);
    if (entry.isDirectory()) inspect(name);
    else if (entry.isFile()) scan(readFileSync(name));
  }
}

async function encrypted() {
  const db = await createLocus(config);
  let saved;
  try {
    for (const [pragma, expected] of Object.entries({
      journal_mode: "wal", foreign_keys: 1, busy_timeout: 5000, synchronous: 1, temp_store: 2,
    })) {
      const [row] = await db.sql.query("PRAGMA " + pragma);
      assert.equal(Object.values(row)[0], expected, pragma);
    }
    const [cipher] = await db.sql.query("PRAGMA cipher_version");
    assert.ok(cipher.cipher_version.length > 0);
    saved = await db.memory.put(content, { metadata: { note: metadata } });
    assert.equal(saved.namespace, "default");
    assert.equal((await db.namespaces.stats("default")).quantization, "int8");
    assert.ok((await db.audit.list()).some(entry => entry.operation === "memory.put"));
    assert.ok(statSync(file + "-wal").size > 32);
    await db.sql.exec("CREATE TEMP TABLE scratch(value TEXT)");
    await db.sql.exec("INSERT INTO scratch VALUES (?)", [content]);
    inspect(path);
    inspect("temp");
    const reader = await openReadOnlyLocus(config);
    try {
      assert.equal((await reader.overview()).encrypted, true);
      assertBehavior("encrypted read returns saved memory", await reader.memory.get(saved.id), saved);
      await assert.rejects(reader.sql.query("DELETE FROM memories"), { code: "SQL_ERROR" });
    } finally {
      await reader.close();
    }
  } finally {
    await db.close();
  }
  inspect(path);
  const digest = () => createHash("sha256").update(readFileSync(file)).digest("hex");
  const before = digest();
  for (const open of [createLocus, openReadOnlyLocus]) {
    for (const encryption of [{ key: Buffer.alloc(31) }, { key: Buffer.alloc(33) }, { key: Buffer.alloc(32) }, "none"]) {
      await assert.rejects(open({ path, encryption }), invalid);
      assert.equal(digest(), before);
    }
    const recovered = await open(config);
    try {
      assert.deepEqual(await recovered.memory.get(saved.id), saved);
    } finally {
      await recovered.close();
    }
  }
  const dev = await createLocus({ path: "development", encryption: "none" });
  try {
    await dev.memory.put(content);
  } finally {
    await dev.close();
  }
  // Positive control for the scanner using a deliberately unencrypted vault.
  assert.throws(() => scan(readFileSync("development/vault.db")), /Sensitive marker/);
}

async function credentials() {
  if (process.platform !== "darwin") {
    for (const open of [createLocus, openReadOnlyLocus]) {
      await assert.rejects(open({ path: "unavailable" }), error =>
        error instanceof LocusError && error.code === invalid.code && /unavailable/.test(error.message));
    }
    assert.ok(!existsSync("unavailable/vault.db"));
    console.log("Unavailable credential backend verified");
    return;
  }
  const isolated = process.env.LOCUS_TEST_KEYCHAIN;
  if (!isolated) return; // Local macOS runs never access the user's Keychain.
  const selected = execFileSync("security", ["default-keychain", "-d", "user"], { encoding: "utf8" });
  assert.equal(realpathSync(selected.trim().replaceAll('"', "")), realpathSync(isolated));
  await assert.rejects(openReadOnlyLocus({ path: "managed" }), invalid);
  await assert.rejects(createLocus({ path }), invalid); // Explicit-key vault has no credential.
  const db = await createLocus({ path: "managed" });
  let saved;
  try {
    saved = await db.memory.put(content);
  } finally {
    await db.close();
  }
  inspect("managed");
  for (const open of [openReadOnlyLocus, createLocus]) {
    const vault = await open({ path: "managed", encryption: "keychain" });
    try {
      assert.deepEqual(await vault.memory.get(saved.id), saved);
    } finally {
      await vault.close();
    }
  }
  console.log("Keychain reopen verified");
}

if (process.argv[2] === "worker") {
  await encrypted();
  await credentials();
} else {
  const temp = resolve("temp");
  mkdirSync(temp);
  const { LOCUS_TEST_KEYCHAIN_HOME, ...env } = process.env;
  if (process.platform === "darwin" && env.LOCUS_TEST_KEYCHAIN) env.HOME = LOCUS_TEST_KEYCHAIN_HOME;
  const result = spawnSync(process.execPath, [process.argv[1], "worker"], {
    env: { ...env, TMPDIR: temp, TEMP: temp, TMP: temp, SQLITE_TMPDIR: temp },
    timeout: 60000,
  });
  if (result.error) throw result.error;
  scan(result.stdout);
  scan(result.stderr);
  assert.equal(result.status, 0, result.stderr.toString());
  if (process.platform !== "darwin") {
    assert.match(result.stdout.toString(), /^Unavailable credential backend verified$/m);
  } else if (process.env.LOCUS_TEST_KEYCHAIN) {
    assert.match(result.stdout.toString(), /^Keychain reopen verified$/m);
  }
  assert.match(result.stderr.toString(), /encryption is disabled/);
}
