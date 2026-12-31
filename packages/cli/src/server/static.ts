import { readFile, realpath } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const studio = fileURLToPath(new URL("../studio/", import.meta.url));
const mime = new Map(Object.entries({
  ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript",
  ".mjs": "text/javascript", ".json": "application/json", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff", ".wasm": "application/wasm",
}));

export async function serveStatic(req: IncomingMessage, res: ServerResponse, directory = studio) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "GET" && req.method !== "HEAD") return res.writeHead(405).end();
  let path: string;
  try {
    path = decodeURIComponent((req.url ?? "/").split("?")[0]);
  } catch {
    return res.writeHead(400).end();
  }
  if (!path.startsWith("/") || path.includes("\\") || path.includes("\0") || path.split("/").includes("..")) {
    return res.writeHead(403).end();
  }
  const root = resolve(directory);
  const asset = extname(path) !== "";
  const file = resolve(root, asset ? path.slice(1) : "index.html");
  if (!file.startsWith(root + sep)) return res.writeHead(403).end();
  try {
    const target = await realpath(file);
    if (!target.startsWith(await realpath(root) + sep)) return res.writeHead(403).end();
    const data = await readFile(target);
    return res.writeHead(200, { "Content-Type": mime.get(extname(file)) ?? "application/octet-stream" }).end(data);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return res.writeHead(404).end();
    if (asset && path !== "/index.html") return res.writeHead(404).end();
    return res.writeHead(200, { "Content-Type": mime.get(".html")! })
      .end("<!doctype html><title>Locus Studio</title><h1>Locus Studio</h1><p>Run pnpm --filter @locus/studio build to build Studio.</p>");
  }
}
