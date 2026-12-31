#!/usr/bin/env node
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { getEngineInfo } from "@locus/sdk";
import { encryptionFor } from "./commands/encryption.js";
import { init } from "./commands/init.js";
import { dev } from "./commands/dev.js";
import { inspect } from "./commands/inspect.js";
import { exportVault } from "./commands/export.js";

const help = `Usage: locus <command> [--path <dir>] [--no-encryption]
  init      Initialize a vault (default .locus) and scaffold ./locus.config.ts
  dev       [--port 4321] [--allow-write] [--open]
  inspect   [--json]
  export    --out <new-file> [--namespace <name>] [--format json|archive]
            Writes plaintext JSON. Archive includes base64 blobs and stored vectors by chunk ID.
            Only archives without --namespace include audit history and custom SQL tables, sequences and views.
            Full archives require custom virtual tables to store their own FTS content.
  -v, --version    Print engine versions
  -h, --help       Show help`;

async function main(argv: string[]) {
  const [command, ...args] = argv;
  if (!command || command.startsWith("-")) {
    const { values } = parseArgs({
      args: argv,
      options: { help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" } },
    });
    if (!values.version) return console.log(help);
    const info = getEngineInfo();
    return console.log(`locus v${info.coreVersion} (sqlite ${info.sqliteVersion}, sqlite-vec ${info.vecVersion}, sqlcipher ${info.cipherVersion})`);
  }

  const flag = { type: "boolean" } as const;
  const value = { type: "string" } as const;
  const common = { path: value, "no-encryption": flag, help: { ...flag, short: "h" } } as const;
  async function vault(values: { path?: string; "no-encryption"?: boolean }) {
    if (values.path === "") throw new Error("Expected a vault path");
    const path = resolve(values.path ?? ".locus");
    const encryption = await encryptionFor(path, !!values["no-encryption"], command === "init");
    return { path, encryption };
  }

  switch (command) {
    case "init": {
      const { values } = parseArgs({ args, options: common });
      if (values.help) return console.log(help);
      const { path, encryption } = await vault(values);
      return init(path, encryption);
    }
    case "inspect": {
      const { values } = parseArgs({ args, options: { ...common, json: flag } });
      if (values.help) return console.log(help);
      const { path, encryption } = await vault(values);
      return inspect(path, encryption, !!values.json);
    }
    case "dev": {
      const { values } = parseArgs({
        args, options: { ...common, port: value, "allow-write": flag, open: flag },
      });
      if (values.help) return console.log(help);
      const port = values.port ?? "4321";
      if (!/^\d+$/.test(port) || Number(port) > 65535) throw new Error("Expected --port 0–65535");
      const { path, encryption } = await vault(values);
      return dev({
        vaultDir: path, encryption, port: Number(port),
        allowWrite: values["allow-write"], open: values.open,
      });
    }
    case "export": {
      const { values } = parseArgs({
        args, options: { ...common, out: value, namespace: value, format: value },
      });
      if (values.help) return console.log(help);
      const { out, namespace, format = "json" } = values;
      if (!out) throw new Error("Missing --out <file>");
      if (namespace === "") throw new Error("Expected a namespace");
      if (format !== "json" && format !== "archive") throw new Error("Expected --format json or archive");
      const { path, encryption } = await vault(values);
      return exportVault(path, encryption, out, namespace, format);
    }
    default:
      throw new Error("Unknown command. Run locus --help");
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error("[locus]", error.message);
  process.exitCode = 1;
});
