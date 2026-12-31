import type { IncomingMessage, ServerResponse } from "node:http";

import type { AnyVaultClient } from "./routes.js";

export interface AuditStreamOptions {
  getClientWithGeneration: () => Promise<{ client: AnyVaultClient; generation: number }>;
  activeStreams: Set<() => void>;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
}

// Numeric cursors remain valid for older clients. New clients echo the
// generation-qualified event ID on automatic reconnect and manual resume.
function parseCursor(raw: string | null) {
  const match = raw?.match(/^(?:(\d+):)?(\d+)$/);
  if (!match) return null;
  const generation = match[1] === undefined ? null : Number(match[1]);
  const id = Number(match[2]);
  if (!Number.isSafeInteger(id) || (generation !== null && !Number.isSafeInteger(generation))) return null;
  return { id, generation };
}

export function handleAuditStream(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  opts: AuditStreamOptions
): void {
  const pollIntervalMs = opts.pollIntervalMs ?? 300;
  const heartbeatIntervalMs = opts.heartbeatIntervalMs ?? 15_000;
  const header = req.headers["last-event-id"];
  const initial = parseCursor(typeof header === "string" ? header : null)
    ?? parseCursor(url.searchParams.get("afterId"));
  let cursor = initial?.id ?? 0;
  let seenGeneration = initial?.generation ?? null;
  let closed = false;
  let polling = false;

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    "X-Content-Type-Options": "nosniff",
  });
  res.flushHeaders?.();
  res.write(": connected\n\n");

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(pollTimer);
    clearInterval(heartbeatTimer);
    opts.activeStreams.delete(cleanup);
    if (!res.writableEnded) {
      res.end();
    }
  };

  const poll = async () => {
    if (closed || polling) return;
    polling = true;
    try {
      const { client, generation } = await opts.getClientWithGeneration();
      if (closed) return;
      if (seenGeneration !== null && seenGeneration !== generation) {
        cursor = 0;
        // Tell clients the vault was replaced so they drop their own cursor and stale
        // entries. Bind even the empty cursor to the new vault.
        res.write(`event: reset\nid: ${generation}:0\ndata: ${JSON.stringify({ generation })}\n\n`);
      }
      seenGeneration = generation;
      const entries = await client.audit.list({
        afterId: cursor,
        limit: 100,
      });
      for (const entry of entries) {
        if (closed) break;
        if (entry.id > cursor) {
          cursor = entry.id;
        }
        const payload = {
          id: entry.id,
          namespace: entry.namespace,
          operation: entry.operation,
          target_id: entry.targetId,
          detail_json:
            typeof entry.detail === "string" ? entry.detail : JSON.stringify(entry.detail ?? {}),
          duration_ms: entry.durationMs,
          created_at: entry.createdAt,
        };
        res.write(`id: ${generation}:${entry.id}\ndata: ${JSON.stringify(payload)}\n\n`);
      }
    } catch {
      // Transient errors (e.g. vault.db replaced mid-tick) are retried on the next interval.
    } finally {
      polling = false;
    }
  };

  const pollTimer = setInterval(() => {
    void poll();
  }, pollIntervalMs);
  pollTimer.unref?.();

  const heartbeatTimer = setInterval(() => {
    if (!closed && !res.writableEnded) {
      res.write(": keepalive\n\n");
    }
  }, heartbeatIntervalMs);
  heartbeatTimer.unref?.();

  opts.activeStreams.add(cleanup);
  req.once("close", cleanup);
  res.once("close", cleanup);
  void poll();
}
