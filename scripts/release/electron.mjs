import { createPackageWithOptions, statFile } from "@electron/asar";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { consumerEnvironment } from "./consumer-env.mjs";
import { artifacts, host } from "./packages.mjs";
import { electronMajors } from "./required.mjs";

const report = {
  commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  target: host, node: process.version, results: [],
};
assert.ok(host, "Unsupported Electron host");
const require = createRequire(import.meta.url);
const installOnly = process.argv[2] === "--install-only";
for (const major of electronMajors) {
  const name = major === electronMajors.at(-1) ? "electron" : "electron" + major;
  const version = require(name + "/package.json").version;
  assert.equal(Number(version.split(".")[0]), major);
  console.log("Preparing Electron", version, host);
  if (!installOnly) {
    report.results.push({ version });
    record("prepare");
  }
  const dist = join(dirname(require.resolve(name + "/package.json")), "dist");
  const executable = relative(dist, require(name));
  assert.ok(!isAbsolute(executable) && !executable.startsWith(".."), "Use the pinned Electron distribution");
  if (!installOnly) {
    await exercise(dist, executable, version);
    record("complete");
  }
}

function record(phase) {
  report.results.at(-1).phase = phase;
  mkdirSync("target", { recursive: true });
  writeFileSync("target/electron.json", JSON.stringify(report));
}

async function exercise(dist, executable, version) {
  const root = mkdtempSync(join(tmpdir(), "locus-electron-"));
  try {
    // Replace the default app in a private copy so Electron boots the archive itself.
    const runtime = join(root, "runtime");
    cpSync(dist, runtime, { recursive: true, verbatimSymlinks: true });
    const original = join(runtime, executable);
    // Electron detects development mode by executable name.
    const exe = join(dirname(original), process.platform === "win32" ? "LocusProbe.exe" : "LocusProbe");
    renameSync(original, exe);
    if (process.platform === "darwin") {
      execFileSync("plutil", ["-replace", "CFBundleExecutable", "-string", "LocusProbe",
        join(dirname(exe), "..", "Info.plist")]);
    }
    const resources = process.platform === "darwin"
      ? join(dirname(exe), "..", "Resources") : join(runtime, "resources");
    rmSync(join(resources, "default_app.asar"));
    const source = join(root, "source");
    const packages = artifacts([host]);
    for (const { pkg, path } of packages) {
      const dest = join(source, "node_modules", pkg.name);
      mkdirSync(dest, { recursive: true });
      execFileSync("tar", ["-xf", path, "-C", dest, "--strip-components=1"]);
    }
    copyFileSync("tests/electron/main.mjs", join(source, "main.mjs"));
    writeFileSync(join(source, "package.json"), JSON.stringify({ name: "locus-probe", main: "main.mjs" }));
    const archive = join(resources, "app.asar");
    await createPackageWithOptions(source, archive, { unpack: "**/*.node" });
    const { pkg, addonBytes } = packages[0];
    const binary = join("node_modules", pkg.name, pkg.main);
    assert.ok(statFile(archive, binary).unpacked);
    assert.equal(readFileSync(join(archive + ".unpacked", binary)).length, addonBytes);
    rmSync(source, { recursive: true });

    const profile = join(root, "profile");
    mkdirSync(profile);
    const { env } = consumerEnvironment(root, true);
    const linux = process.platform === "linux";
    for (const phase of ["write", "reopen"]) {
      record(phase);
      const args = [`--user-data-dir=${profile}`, "--disable-gpu"];
      if (linux) args.unshift("-a", exe, "--no-sandbox");
      execFileSync(linux ? "xvfb-run" : exe, args, {
        cwd: root, env: { ...env, LOCUS_PHASE: phase }, timeout: 60000, killSignal: "SIGKILL", stdio: "inherit",
      });
      assert.equal(readFileSync(join(profile, phase + ".ok"), "utf8"), version);
      console.log("Electron", version, host, phase, "passed");
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}
