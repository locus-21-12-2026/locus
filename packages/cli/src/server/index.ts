import { statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import {
  createLocus,
  openReadOnlyLocus,
  type Embedder,
  type EncryptionConfig,
} from "@locus/sdk";

import { apiRoutes, handleApiRoute, matchApiRoute, sendJson, type AnyVaultClient } from "./routes.js";
import { createSecurity } from "./security.js";
import { handleAuditStream } from "./sse.js";
import { serveStatic } from "./static.js";

export interface DevServerOptions {
  vaultDir: string;
  encryption: EncryptionConfig;
  port?: number;
  allowWrite?: boolean;
  embedder?: Embedder;
  staticDir?: string;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
}

export interface DevServerHandle {
  host: "127.0.0.1";
  port: number;
  token: string;
  url: string;
  tokenizedUrl: string;
  allowWrite: boolean;
  close(): Promise<void>;
}

class VaultNotFoundError extends Error {
  readonly status = 503;

  constructor(vaultDbPath: string) {
    super(`Vault database not found at ${vaultDbPath}`);
  }
}

function readInode(path: string): bigint | number | null {
  try {
    return statSync(path, { bigint: true }).ino;
  } catch {
    return null;
  }
}

const MAX_REOPEN_ATTEMPTS = 5;

export class VaultManager {
  private readonly vaultDbPath: string;
  private client: AnyVaultClient | null = null;
  private currentIno: bigint | number | null = null;
  private generation = 0;
  private openPromise: Promise<AnyVaultClient> | null = null;

  constructor(
    private readonly vaultDir: string,
    private readonly encryption: EncryptionConfig,
    private readonly allowWrite: boolean,
    private readonly embedder?: Embedder,
    private readonly openClient?: () => Promise<AnyVaultClient>
  ) {
    this.vaultDbPath = join(vaultDir, "vault.db");
  }

  async getClient(): Promise<AnyVaultClient> {
    const ino = readInode(this.vaultDbPath);
    if (ino !== null && this.client !== null && this.currentIno === ino) {
      return this.client;
    }
    if (this.openPromise) {
      return this.openPromise;
    }
    this.openPromise = this.reopen().finally(() => {
      this.openPromise = null;
    });
    return this.openPromise;
  }

  async getClientWithGeneration(): Promise<{ client: AnyVaultClient; generation: number }> {
    const client = await this.getClient();
    return { client, generation: this.generation };
  }

  private async open(): Promise<AnyVaultClient> {
    if (this.openClient) {
      return this.openClient();
    }
    return this.allowWrite
      ? createLocus({
          path: this.vaultDir,
          encryption: this.encryption,
          embedder: this.embedder,
        })
      : openReadOnlyLocus({
          path: this.vaultDir,
          encryption: this.encryption,
          embedder: this.embedder,
        });
  }

  private async reopen(): Promise<AnyVaultClient> {
    if (this.client !== null) {
      const old = this.client;
      this.client = null;
      this.currentIno = null;
      try {
        await old.close();
      } catch {
        // Ignore close errors while replacing stale inode handles.
      }
    }

    for (let attempt = 0; attempt < MAX_REOPEN_ATTEMPTS; attempt++) {
      const beforeIno = readInode(this.vaultDbPath);
      if (beforeIno === null && !this.allowWrite) {
        throw new VaultNotFoundError(this.vaultDbPath);
      }

      const next = await this.open();
      const afterIno = readInode(this.vaultDbPath);

      // Only bind the handle to an inode that was stable across the async open;
      // otherwise the connection may point at a replaced (stale) file.
      if (afterIno !== null && (beforeIno === null || afterIno === beforeIno)) {
        this.client = next;
        this.currentIno = afterIno;
        this.generation += 1;
        return next;
      }

      try {
        await next.close();
      } catch {
        // Ignore close errors for handles opened on a replaced file.
      }
    }

    throw new Error(`Vault database at ${this.vaultDbPath} changed continuously while opening`);
  }

  async close(): Promise<void> {
    if (this.openPromise) {
      try {
        await this.openPromise;
      } catch {
        // Ignore pending open errors during shutdown.
      }
    }
    if (this.client !== null) {
      const current = this.client;
      this.client = null;
      this.currentIno = null;
      await current.close();
    }
  }
}

export async function startDevServer(options: DevServerOptions): Promise<DevServerHandle> {
  const requestedPort = options.port ?? 4321;
  if (
    requestedPort !== 0 &&
    (!Number.isInteger(requestedPort) || requestedPort < 1 || requestedPort > 65535)
  ) {
    throw new Error(`Invalid port: ${requestedPort}`);
  }

  const allowWrite = options.allowWrite === true;
  const encrypted = options.encryption !== "none";
  const manager = new VaultManager(
    options.vaultDir,
    options.encryption,
    allowWrite,
    options.embedder
  );
  const activeStreams = new Set<() => void>();
  let security: ReturnType<typeof createSecurity> | null = null;

  const server = createServer((req, res) => {
    void (async () => {
      if (!security || !security.authorize(req, res)) return;
      const url = new URL(req.url ?? "/", `http://${security.host}:${security.port}`);

      const route = matchApiRoute(url.pathname);
      if (!route) {
        if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
          sendJson(res, 404, { error: "API endpoint not found" });
        } else {
          await serveStatic(req, res, options.staticDir);
        }
        return;
      }
      if (req.method !== apiRoutes[route]) {
        if (route === "/api/audit/stream") res.writeHead(405).end();
        else sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      if (route === "/api/audit/stream") {
        handleAuditStream(req, res, url, {
          getClientWithGeneration: () => manager.getClientWithGeneration(),
          activeStreams,
          pollIntervalMs: options.pollIntervalMs,
          heartbeatIntervalMs: options.heartbeatIntervalMs,
        });
        return;
      }

      await handleApiRoute(route, req, res, url, {
        vaultDir: options.vaultDir,
        allowWrite,
        encrypted,
        embedder: options.embedder,
        getClient: () => manager.getClient(),
      });
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const boundPort = (server.address() as AddressInfo).port;
  security = createSecurity(boundPort, "127.0.0.1");
  const url = `http://127.0.0.1:${boundPort}`;
  const tokenizedUrl = `${url}/?token=${security.token}`;

  let closed = false;
  return {
    host: "127.0.0.1",
    port: boundPort,
    token: security.token,
    url,
    tokenizedUrl,
    allowWrite,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      for (const stop of [...activeStreams]) {
        stop();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await manager.close();
    },
  };
}
