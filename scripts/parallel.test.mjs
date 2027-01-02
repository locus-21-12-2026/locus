import assert from "node:assert/strict";
import { delimiter, dirname, resolve } from "node:path";
import { test } from "node:test";
import { compatibility, parallel, run } from "./release/parallel.mjs";
import { batches, packagedNodes } from "./release/required.mjs";

test("only independent host checks overlap", () => {
  assert.deepEqual(batches.filter(group => group.length > 1), [
    ["check:docs", "check:coverage", "test:scripts"],
    ["test:sdk", "--filter @locus/cli test", "test:studio"],
  ]);
});

test("all runtimes start before any finishes and use their own executable and PATH", async () => {
  const env = { Path: "original" };
  for (const major of packagedNodes) env["LOCUS_NODE_" + major] = resolve("Node " + major, "node");
  const started = [];
  const completed = [];
  const result = compatibility(env, async (node, args, child) => {
    const major = packagedNodes[started.length];
    started.push(major);
    assert.equal(node, env["LOCUS_NODE_" + major]);
    assert.deepEqual(args, ["scripts/release/consumer.mjs", "--host-only", "--runtime=" + major]);
    assert.equal(child.Path, dirname(node) + delimiter + "original");
    if (major === 22) throw new Error("failed probe");
    await new Promise(done => setImmediate(done));
    completed.push(major);
  });
  assert.deepEqual(started, packagedNodes);
  await assert.rejects(result, error => {
    assert.deepEqual(error.errors.map(e => e.message), ["failed probe"]);
    return true;
  });
  assert.deepEqual(completed, [20, 26]);
  assert.equal(env.Path, "original");
  delete env.LOCUS_NODE_20;
  await assert.rejects(compatibility(env, () => {}), AggregateError);
});

test("nonzero exits and spawn errors both fail the batch", async () => {
  await assert.rejects(parallel([process.execPath, resolve("absent-node")],
    node => run(node, ["-e", "process.exit(2)"], process.env)), error => {
    assert.match(error.errors[0].message, /failed \(2\)/);
    assert.equal(error.errors[1].code, "ENOENT");
    return true;
  });
});
