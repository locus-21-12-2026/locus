import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { open, readFile, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startDevServer, type DevServerOptions } from "../server/index.js";

export async function loadEmbedder() {
  const config = resolve("locus.config.ts");
  if (!existsSync(config)) return;
  try {
    const url = pathToFileURL(config).href;
    const module = await import(url).catch(async error => {
      // Node 20 doesn't load .ts. Newer Node can parse the scaffold as CommonJS
      // under a CommonJS package. Retry only module-format failures, keeping
      // native type stripping and relative imports where supported.
      const commonJsParseError = error instanceof SyntaxError &&
        /^(Unexpected token 'export'|Cannot use import statement outside a module)/.test(error.message) &&
        (error.stack?.startsWith(config + ":") || error.stack?.startsWith(url + ":"));
      if (error.code !== "ERR_UNKNOWN_FILE_EXTENSION" && !commonJsParseError) throw error;
      const sibling = `${config}.${randomUUID()}.${commonJsParseError ? "mts" : "mjs"}`;
      const file = await open(sibling, "wx", 0o600);
      try {
        await file.writeFile(await readFile(config));
        return await import(pathToFileURL(sibling).href);
      } finally {
        await file.close();
        await unlink(sibling);
      }
    });
    return module.default?.embedder ?? module.embedder;
  } catch {
    throw new Error("Could not load locus.config.ts. Check the config and Node TypeScript support.");
  }
}

export async function dev({ open, ...options }: DevServerOptions & { open?: boolean }) {
  const server = await startDevServer({ ...options, embedder: await loadEmbedder() });
  const stop = async () => {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await server.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  console.log(server.tokenizedUrl);
  if (open) {
    const program = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer.exe" : "xdg-open";
    const env = { ...process.env };
    delete env.LOCUS_KEY;
    const child = spawn(program, [server.tokenizedUrl], { stdio: "ignore", detached: true, env });
    child.on("error", () => console.error("Could not open browser. Use the Studio URL above."));
    child.unref();
  }
}
