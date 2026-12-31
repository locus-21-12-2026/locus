import { existsSync, readdirSync, statSync } from "node:fs";
import { arch, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const dirArgIndex = process.argv.indexOf("--dir");
const napiDir =
  dirArgIndex !== -1 && process.argv[dirArgIndex + 1]
    ? resolve(process.argv[dirArgIndex + 1])
    : join(rootDir, "crates", "locus-napi");
const maxBytes = 8 * 1024 * 1024; // 8 MiB ceiling

function expectedBinaryName() {
  const os = platform();
  const cpu = arch();
  if (os === "darwin") return `locus-napi.darwin-${cpu}.node`;
  if (os === "linux") return `locus-napi.linux-${cpu}-gnu.node`;
  if (os === "win32") return `locus-napi.win32-${cpu}-msvc.node`;
  return null;
}

if (!existsSync(napiDir)) {
  console.error(`Native addon directory not found: ${napiDir}`);
  process.exit(1);
}

const expected = expectedBinaryName();
const candidates = [];

if (expected && existsSync(join(napiDir, expected))) {
  candidates.push(expected);
} else {
  for (const entry of readdirSync(napiDir)) {
    if (entry.startsWith("locus-napi.") && entry.endsWith(".node")) {
      candidates.push(entry);
    }
  }
}

if (candidates.length === 0) {
  console.error(
    `No compiled native addon found in ${napiDir}. Run 'pnpm build:native:release' first.`
  );
  process.exit(1);
}

let failed = false;
for (const file of candidates) {
  const fullPath = join(napiDir, file);
  const sizeBytes = statSync(fullPath).size;
  const sizeMiB = (sizeBytes / (1024 * 1024)).toFixed(2);
  if (sizeBytes > maxBytes) {
    console.error(
      `[FAIL] ${file}: ${sizeMiB} MiB (${sizeBytes} bytes) exceeds 8.00 MiB (${maxBytes} bytes) budget`
    );
    failed = true;
  } else {
    console.log(
      `[PASS] ${file}: ${sizeMiB} MiB (${sizeBytes} bytes) <= 8.00 MiB (${maxBytes} bytes) budget`
    );
  }
}

process.exit(failed ? 1 : 0);
