import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const defaultRootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const rootArgIndex = process.argv.indexOf("--root");
const rootDir =
  rootArgIndex !== -1 && process.argv[rootArgIndex + 1]
    ? resolve(process.argv[rootArgIndex + 1])
    : defaultRootDir;
const ignoredDirs = new Set([".git", "node_modules", "target", "dist"]);
const numberedPrefixRe = /^\d+[-_]/;
const linkRe = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

const mdFiles = [];
const numberedDocs = [];

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (ignoredDirs.has(entry)) {
      continue;
    }
    const fullPath = join(dir, entry);
    const stats = statSync(fullPath);
    if (stats.isDirectory()) {
      walk(fullPath);
    } else if (entry.endsWith(".md")) {
      const rel = relative(rootDir, fullPath).split(sep).join("/");
      mdFiles.push(fullPath);
      if (rel.startsWith("docs/") && numberedPrefixRe.test(entry)) {
        numberedDocs.push(rel);
      }
    }
  }
}

walk(rootDir);
mdFiles.sort();

const brokenLinks = [];

for (const filePath of mdFiles) {
  const content = readFileSync(filePath, "utf8");
  const relFile = relative(rootDir, filePath);
  for (const match of content.matchAll(linkRe)) {
    const rawTarget = match[1].trim();
    if (
      rawTarget.startsWith("http://") ||
      rawTarget.startsWith("https://") ||
      rawTarget.startsWith("mailto:") ||
      rawTarget.startsWith("#")
    ) {
      continue;
    }

    const targetWithoutHash = rawTarget.split("#")[0];
    if (!targetWithoutHash) {
      continue;
    }

    const resolved = normalize(resolve(dirname(filePath), targetWithoutHash));
    if (!existsSync(resolved)) {
      brokenLinks.push(`${relFile} -> ${rawTarget}`);
    }
  }
}

if (numberedDocs.length > 0 || brokenLinks.length > 0) {
  if (numberedDocs.length > 0) {
    console.error("Numbered doc filenames are disallowed under docs/:");
    for (const file of numberedDocs) {
      console.error(`  - ${file}`);
    }
  }
  if (brokenLinks.length > 0) {
    console.error("Broken relative Markdown links found:");
    for (const link of brokenLinks) {
      console.error(`  - ${link}`);
    }
  }
  process.exit(1);
}

console.log(
  `Checked ${mdFiles.length} markdown files: 0 broken links, 0 numbered doc filenames.`
);
