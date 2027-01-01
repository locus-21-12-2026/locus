import { app } from "electron";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

async function run() {
  await app.whenReady();
  assert.equal(process.type, "browser");
  assert.ok(app.isPackaged);
  assert.equal(app.getAppPath(), join(process.resourcesPath, "app.asar"));
  const { createLocus } = await import("@locus/sdk");
  const root = app.getPath("userData");
  const path = join(root, "vault");
  const keyFile = join(root, "key");
  const record = join(root, "record.json");
  const phase = process.env.LOCUS_PHASE;
  if (phase === "write") {
    writeFileSync(keyFile, randomBytes(32), { flag: "wx", mode: 0o600 });
  } else {
    assert.equal(phase, "reopen");
    await assert.rejects(createLocus({ path, encryption: { key: randomBytes(32) } }),
      { code: "ENCRYPTION_KEY_INVALID" });
  }

  const db = await createLocus({ path, encryption: { key: readFileSync(keyFile) } });
  try {
    const [cipher] = await db.sql.query("PRAGMA cipher_version");
    assert.ok(cipher.cipher_version.length);
    if (phase === "write") {
      const saved = await db.memory.put("Synthetic Electron restart probe");
      writeFileSync(record, JSON.stringify(saved));
    } else {
      const saved = JSON.parse(readFileSync(record));
      assert.deepEqual(await db.memory.get(saved.id), saved);
    }
  } finally {
    await db.close();
  }
  writeFileSync(join(root, phase + ".ok"), process.versions.electron);
}

run().then(() => app.exit(0), error => {
  const location = error.stack?.match(/main\.mjs:\d+:\d+/)?.[0];
  console.error("Electron vault test failed", error.code ?? error.name, error.cause?.code, location);
  app.exit(1);
});
