import { behaviors } from "./behaviors.mjs";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const read = path => readFileSync(path, "utf8");
const sdk = "packages/sdk/src/index.ts";
const cli = "packages/cli/src/index.ts";
const routes = "packages/cli/src/server/routes.ts";
const app = "packages/studio/src/App.tsx";

// Studio-only checks install just Studio's build toolchain.
const compiler = name => createRequire(resolve("packages", name, "package.json"));
const ts = (() => {
  try { return compiler("sdk")("typescript"); }
  catch { return compiler("studio")("typescript"); }
})();

export function inventory() {
  const program = ts.createProgram([sdk, cli, routes, app], {
    noEmit: true, types: [], module: ts.ModuleKind.NodeNext, jsx: ts.JsxEmit.ReactJSX,
  });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(sdk);
  const features = { sdk: [], methods: [], native: [], cli: [], http: [], studio: [] };
  for (const symbol of checker.getExportsOfModule(checker.getSymbolAtLocation(source))) {
    features.sdk.push(symbol.name);
    if (!["LocusClient", "ReadOnlyLocusClient"].includes(symbol.name)) continue;
    const client = checker.getDeclaredTypeOfSymbol(symbol);
    for (const member of client.getProperties()) {
      const name = symbol.name + "." + member.name;
      const type = checker.getTypeOfSymbolAtLocation(member, source);
      if (type.getCallSignatures().length) features.methods.push(name);
      else for (const method of type.getProperties()) features.methods.push(name + "." + method.name);
    }
  }
  const native = "crates/locus-napi/src";
  for (const file of readdirSync(native, { recursive: true }).filter(file => file.endsWith(".rs"))) {
    let owner = "";
    for (const match of read(native + "/" + file).matchAll(/^impl (\w+) \{|#\[napi[^\]]*\]\s*pub (?:async )?fn (\w+)/gm)) {
      if (match[1]) owner = match[1] + ".";
      else features.native.push(owner + match[2]);
    }
  }
  function visit(path, inspect) {
    function walk(node) { inspect(node); ts.forEachChild(node, walk); }
    walk(program.getSourceFile(path));
  }
  visit(cli, node => {
    if (ts.isCaseClause(node) && ts.isStringLiteral(node.expression)) features.cli.push(node.expression.text);
  });
  visit(routes, node => {
    if (ts.isPropertyAssignment(node) && node.name.text?.startsWith("/api/")) {
      features.http.push(node.initializer.text + " " + node.name.text);
    }
  });
  visit(app, node => {
    if (ts.isVariableDeclaration(node) && node.name.text === "views") {
      for (const view of node.initializer.elements) features.studio.push(view.properties.find(p => p.name.text === "id").initializer.text);
    }
  });
  return features;
}

export function verifyCoverage(actual, manifest) {
  assert.equal(manifest.version, 1);
  for (const { file, feature } of behaviors) {
    const surface = feature.includes(".") ? "methods" : "sdk";
    assert.ok(manifest.groups.some(group => group.tests.includes("tests/consumer/" + file) &&
      group.features.some(([kind, ...names]) => kind === surface && names.includes(feature))),
    "Missing behavior mapping for " + feature);
  }
  const mapped = Object.fromEntries(Object.keys(actual).map(key => [key, []]));
  for (const { owner, spec, tests, features } of manifest.groups) {
    assert.ok(owner && tests.length && features.length);
    assert.ok(spec.startsWith("docs/engineering/") && statSync(spec).isFile());
    for (const path of tests) {
      assert.match(path, /^(tests\/(acceptance|agents|consumer)\/|packages\/[^/]+\/(test|browser)\/)[\w.-]+\.(mjs|mts)$/);
      assert.ok(statSync(path).size);
    }
    for (const [surface, ...names] of features) mapped[surface].push(...names);
  }
  for (const [surface, names] of Object.entries(actual)) {
    assert.ok(names.length, "Empty inventory for " + surface);
    assert.deepEqual(mapped[surface].sort(), [...names].sort(), "Review coverage mapping for " + surface);
  }
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const actual = inventory();
  verifyCoverage(actual, JSON.parse(read("scripts/release/coverage.json")));
  for (const [surface, names] of Object.entries(actual)) console.log(surface, names.length, "mapped");
  console.log(behaviors.length, "required behaviors mapped (execution checked by test:consumer)");
}
