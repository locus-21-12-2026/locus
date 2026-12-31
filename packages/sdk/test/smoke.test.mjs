import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { LocusError, getEngineInfo, runSmokeTest } from "../dist/index.js";

test("getEngineInfo reports SQLite, sqlite-vec, and SQLCipher versions", () => {
  const info = getEngineInfo();
  assert.ok(info.coreVersion.length > 0);
  assert.ok(info.sqliteVersion.length > 0);
  assert.ok(info.vecVersion.length > 0);
  assert.ok(info.cipherVersion.length > 0, "SQLCipher must be active");
});

test("runSmokeTest encrypts vault, runs FTS5 + vec0 KNN, and rejects wrong key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "locus-sdk-smoke-"));
  const dbPath = join(dir, "vault.db");
  const key = new Uint8Array(32).fill(0x42);
  const wrongKey = new Uint8Array(32).fill(0x99);

  try {
    const report = await runSmokeTest(dbPath, { key });
    assert.equal(report.encrypted, true);
    assert.equal(report.journalMode.toLowerCase(), "wal");
    assert.equal(report.ftsHits.length, 1);
    assert.equal(report.vecHits.length, 1);
    assert.ok(Math.abs(report.vecHits[0].distance) < 1e-4);

    const rawBytes = readFileSync(dbPath);
    assert.equal(
      rawBytes.includes(Buffer.from("LOCUS_SECRET_SMOKE_MARKER")),
      false,
      "plaintext marker must not appear in encrypted vault.db"
    );

    await assert.rejects(
      () => runSmokeTest(dbPath, { key: wrongKey }),
      (err) => {
        assert.ok(err instanceof LocusError);
        assert.equal(err.code, "ENCRYPTION_KEY_INVALID");
        return true;
      }
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
