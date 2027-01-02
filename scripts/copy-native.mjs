import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { arch, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const profile = process.argv[2] === "release" ? "release" : "debug";

// On macOS, stripping during linking can leave a misaligned Mach-O string
// table. Strip the finished dylib with Apple's tool before loading it in Node.
const stripAfterLink = platform() === "darwin" && profile === "release";
const cargoArgs = [stripAfterLink ? "rustc" : "build", "-p", "locus-napi"];
if (profile === "release") {
  cargoArgs.push("--release");
  if (stripAfterLink) cargoArgs.push("--", "-C", "strip=none");
}

console.log(`[locus] Running: cargo ${cargoArgs.join(" ")}`);
execFileSync("cargo", cargoArgs, { cwd: rootDir, stdio: "inherit" });

const os = platform();
const cpu = arch();

let srcName;
let destName;
if (os === "darwin") {
  srcName = "liblocus_napi.dylib";
  destName = `locus-napi.darwin-${cpu}.node`;
} else if (os === "linux") {
  srcName = "liblocus_napi.so";
  destName = `locus-napi.linux-${cpu}-gnu.node`;
} else if (os === "win32") {
  srcName = "locus_napi.dll";
  destName = `locus-napi.win32-${cpu}-msvc.node`;
} else {
  throw new Error(`Unsupported platform: ${os}-${cpu}`);
}

const srcPath = resolve(rootDir, process.env.CARGO_TARGET_DIR || "target", profile, srcName);
if (!existsSync(srcPath)) {
  throw new Error(`Expected native build artifact not found: ${srcPath}`);
}

const outDir = join(rootDir, "crates", "locus-napi");
mkdirSync(outDir, { recursive: true });
const destPath = join(outDir, destName);
if (stripAfterLink) {
  execFileSync("xcrun", ["strip", "-x", "-o", destPath, srcPath], { stdio: "inherit" });
} else {
  copyFileSync(srcPath, destPath);
}

const sizeBytes = statSync(destPath).size;
const sizeMB = (sizeBytes / (1024 * 1024)).toFixed(2);
console.log(`[locus] Built ${destPath} (${sizeMB} MiB, ${sizeBytes} bytes)`);
