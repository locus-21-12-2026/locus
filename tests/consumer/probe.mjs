// Copied to the consumer directory so all module resolution starts outside the repo.
import assert from "node:assert/strict";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { join, sep } from "node:path";
import { createLocus, getEngineInfo, LocusError } from "@locus/sdk";

const [mode, version, target] = process.argv.slice(2);
const name = `@locus/core-${target}`;
const entry = fileURLToPath(import.meta.resolve("@locus/sdk"));
const fromSdk = createRequire(entry);
const modules = realpathSync("node_modules") + sep;
assert.ok(entry.startsWith(modules));

if (mode === "legacy") {
  // The original tarball imported successfully but failed on the first vault open.
  await assert.rejects(createLocus({ path: "legacy", encryption: { key: readFileSync("key") } }), error => {
    assert.ok(error instanceof LocusError);
    assert.equal(error.code, "NATIVE_LOAD_ERROR");
    assert.equal(error.cause.code, "MODULE_NOT_FOUND");
    assert.ok(error.message.includes(name));
    return true;
  });
} else if (["missing", "broken", "unsupported"].includes(mode)) {
  if (mode === "unsupported") {
    os.arch = () => "unsupported";
    syncBuiltinESMExports();
  }
  if (mode === "broken") {
    const addon = fromSdk.resolve(name);
    assert.ok(addon.startsWith(modules));
    writeFileSync(addon, "broken");
  }
  assert.throws(getEngineInfo, error => {
    assert.ok(error instanceof LocusError);
    assert.equal(error.code, "NATIVE_LOAD_ERROR");
    if (mode === "unsupported") assert.match(error.message, /Unsupported target/);
    else {
      assert.ok(error.message.includes(name));
      assert.equal(error.cause.code, mode === "missing" ? "MODULE_NOT_FOUND" : "ERR_DLOPEN_FAILED");
      if (mode === "missing") assert.match(error.message, /optional dependencies/);
    }
    return true;
  });
} else {
  const pkg = JSON.parse(readFileSync(join("node_modules", "@locus/sdk/package.json")));
  assert.equal(pkg.version, version);
  for (const dep of Object.keys(pkg.optionalDependencies)) {
    if (dep !== name) assert.throws(() => fromSdk.resolve(dep), { code: "MODULE_NOT_FOUND" });
  }
  assert.ok(fromSdk.resolve(name).startsWith(modules));
  assert.equal(fromSdk(name + "/package.json").version, version);
  assert.equal(getEngineInfo().coreVersion, version);

  const config = {
    path: process.argv[5], encryption: { key: readFileSync("key") },
    embedder: {
      modelId: "offline", dimensions: 3,
      async embed(texts) {
        return texts.map(t => [Number(t.includes("Paris")), Number(t.includes("hotel")), 1]);
      },
    },
  };
  const db = await createLocus(config);
  try {
    if (mode === "write") {
      const [train] = await db.memory.putMany([{ content: "Paris train" }, { content: "London hotel" }]);
      const session = await db.sessions.create();
      await db.checkpoints.save(session.id, { step: 1, state: { train: train.id } });
      writeFileSync("session", session.id);
    } else {
      const [hit] = await db.memory.search("Paris", { hybrid: true });
      assert.equal(hit.content, "Paris train");
      assert.ok(hit.ftsScore && hit.vectorScore);
      const session = readFileSync("session", "utf8");
      const verify = async () => {
        const checkpoint = await db.checkpoints.load(session);
        assert.deepEqual(checkpoint.state, { train: hit.id }, "Misdirected checkpoint");
      };
      await verify();
      if (mode === "regression") {
        // Corrupt only this disposable session. The same read must now fail.
        const previous = await db.checkpoints.load(session);
        await db.checkpoints.save(session, {
          step: 2, parentCheckpointId: previous.id, state: { train: "wrong-record" },
        });
        await assert.rejects(verify(), { code: "ERR_ASSERTION", message: /Misdirected checkpoint/ });
      }
    }
  } finally {
    await db.close();
  }
  await assert.rejects(createLocus({ ...config, encryption: { key: Buffer.alloc(32) } }),
    { code: "ENCRYPTION_KEY_INVALID" });
}
