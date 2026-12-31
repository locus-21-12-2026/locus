import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Use the pinned build toolchain without installing dev dependencies in the consumer.
const require = createRequire(new URL("../../packages/sdk/package.json", import.meta.url));
const ts = require("typescript");
export const compiler = ts.version;

export function checkTypes(cwd) {
  const program = ts.createProgram([join(cwd, "consumer.mts")], {
    strict: true, noEmit: true, module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2022,
    types: ["node"], typeRoots: [fileURLToPath(new URL("../../packages/sdk/node_modules/@types", import.meta.url))],
  });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  if (diagnostics.length) {
    throw new Error(ts.formatDiagnostics(diagnostics, {
      getCanonicalFileName: name => name, getCurrentDirectory: () => cwd, getNewLine: () => "\n",
    }));
  }

  // Track the declaration graph reachable from the installed public entry point.
  const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
  const declarations = {};
  for (const source of program.getSourceFiles()) {
    const file = source.fileName.split("/@locus/sdk/dist/")[1];
    if (file) declarations[file] = createHash("sha256").update(printer.printFile(source)).digest("hex");
  }
  assert.ok(declarations["index.d.ts"]);
  const baseline = JSON.parse(readFileSync(new URL("./sdk-baseline.json", import.meta.url)));
  assert.deepEqual(declarations, baseline.declarations, "SDK declaration changes require compatibility review");
}
