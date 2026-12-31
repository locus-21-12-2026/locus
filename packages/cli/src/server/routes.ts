import { readdirSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";

import {
  LocusError,
  type Embedder,
  type LocusClient,
  type ReadOnlyLocusClient,
  type SqlParam,
} from "@locus/sdk";

import { requireWrite } from "./security.js";

export type AnyVaultClient = ReadOnlyLocusClient | LocusClient;

export interface RouteContext {
  vaultDir: string;
  allowWrite: boolean;
  encrypted: boolean;
  embedder?: Embedder;
  getClient: () => Promise<AnyVaultClient>;
}

const MAX_JSON_BODY_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") {
    return value >= MIN_SAFE && value <= MAX_SAFE ? Number(value) : value.toString();
  }
  return value;
}

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, jsonReplacer);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new HttpError(413, "Request body exceeds 1 MiB limit");
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, "JSON body must be an object");
  }
  return parsed as Record<string, unknown>;
}

function parseIntParam(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null || raw === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function parseMetadata(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || raw === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function stripLeadingSqlTrivia(sql: string): string {
  let rest = sql;
  while (true) {
    rest = rest.replace(/^[\s;\uFEFF]+/, "");
    if (rest.startsWith("--")) {
      const nl = rest.indexOf("\n");
      rest = nl === -1 ? "" : rest.slice(nl + 1);
    } else if (rest.startsWith("/*")) {
      const end = rest.indexOf("*/");
      rest = end === -1 ? "" : rest.slice(end + 2);
    } else {
      return rest;
    }
  }
}

function isReadOnlySql(sql: string): boolean {
  const trimmed = stripLeadingSqlTrivia(sql);
  const match = /^[a-zA-Z]+/.exec(trimmed);
  if (!match) return false;
  const keyword = match[0].toUpperCase();
  return keyword === "SELECT" || keyword === "WITH" || keyword === "VALUES";
}

function returnsRowsSql(sql: string): boolean {
  if (isReadOnlySql(sql)) return true;
  const trimmed = stripLeadingSqlTrivia(sql);
  const match = /^[a-zA-Z]+/.exec(trimmed);
  if (match) {
    const keyword = match[0].toUpperCase();
    if (keyword === "EXPLAIN" || keyword === "PRAGMA") return true;
  }
  return /\bRETURNING\b/i.test(sql);
}

/**
 * Map a raw sqlite-vec distance onto a cosine-distance scale (0 = identical, 2 = opposite)
 * so hits from namespaces with different quantization modes can be ranked together.
 * - float32: stored with `distance_metric=cosine`, already a cosine distance.
 * - int8: unit vectors scaled by 127 and compared with Euclidean L2, so
 *   cos_dist = (L2 / 127)^2 / 2.
 * - binary: sign bits compared with Hamming distance h over D bits; the angle is
 *   approximately pi * h / D (SimHash), so cos_dist = 1 - cos(pi * h / D).
 */
export function toCosineDistance(
  distance: number,
  quantization: string,
  dimensions: number | null
): number {
  switch (quantization) {
    case "int8": {
      const unit = distance / 127;
      return Math.min(2, (unit * unit) / 2);
    }
    case "binary": {
      if (!dimensions || dimensions <= 0) return 1;
      const fraction = Math.min(1, Math.max(0, distance / dimensions));
      return 1 - Math.cos(Math.PI * fraction);
    }
    default:
      return distance;
  }
}

function fileSizeOrZero(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function blobsDiskBytes(vaultDir: string): number {
  const root = join(vaultDir, "blobs");
  let total = 0;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item) continue;
    let entries;
    try {
      entries = readdirSync(item.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === ".tmp") continue;
      const fullPath = join(item.dir, entry.name);
      if (item.depth < 2 && entry.isDirectory()) {
        stack.push({ dir: fullPath, depth: item.depth + 1 });
      } else if (item.depth === 2 && entry.isFile() && entry.name.endsWith(".lblob")) {
        total += fileSizeOrZero(fullPath);
      }
    }
  }
  return total;
}

function parseSqlParams(raw: unknown): SqlParam[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new HttpError(400, "sql params must be an array");
  }
  return raw.map((item) => {
    if (
      item === null ||
      typeof item === "string" ||
      typeof item === "number" ||
      typeof item === "boolean"
    ) {
      if (typeof item === "boolean") return item ? 1 : 0;
      return item;
    }
    throw new HttpError(400, "Unsupported SQL parameter type");
  });
}

function decodeIdSegment(encoded: string): string | null {
  try {
    const decoded = decodeURIComponent(encoded);
    if (!decoded || decoded === "." || decoded === ".." || decoded.includes("\0")) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

function mapErrorStatus(err: unknown): { status: number; message: string } {
  if (err instanceof HttpError) {
    return { status: err.status, message: err.message };
  }
  if (err instanceof LocusError) {
    switch (err.code) {
      case "SQL_ERROR":
        return { status: 400, message: err.message };
      case "MEMORY_NOT_FOUND":
      case "BLOB_NOT_FOUND":
      case "NAMESPACE_NOT_FOUND":
        return { status: 404, message: err.message };
      case "STORAGE_LOCKED":
        return { status: 503, message: err.message };
      default:
        return { status: 500, message: err.message };
    }
  }
  if (typeof err === "object" && err !== null && "status" in err && typeof err.status === "number") {
    return {
      status: err.status,
      message: err instanceof Error ? err.message : "Server error",
    };
  }
  return { status: 500, message: err instanceof Error ? err.message : "Internal server error" };
}

export const apiRoutes = {
  "/api/overview": "GET",
  "/api/tables": "GET",
  "/api/sql": "POST",
  "/api/memories": "GET",
  "/api/memories/:id": "GET",
  "/api/search": "POST",
  "/api/blobs": "GET",
  "/api/blobs/:id": "GET",
  "/api/sessions": "GET",
  "/api/sessions/:id/checkpoints": "GET",
  "/api/audit/stream": "GET",
} as const;

type ApiRoute = keyof typeof apiRoutes;

export function matchApiRoute(path: string): ApiRoute | undefined {
  return (Object.keys(apiRoutes) as ApiRoute[]).find(route => {
    const [prefix, suffix] = route.split(":id");
    return suffix === undefined ? path === route : path.startsWith(prefix) && path.endsWith(suffix);
  });
}

export async function handleApiRoute(
  route: Exclude<ApiRoute, "/api/audit/stream">,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: RouteContext
): Promise<void> {
  const path = url.pathname;

  try {
    if (route === "/api/overview") {
      const client = await ctx.getClient();
      if ("overview" in client) {
        const stats = await client.overview();
        sendJson(res, 200, {
          allowWrite: ctx.allowWrite,
          encrypted: stats.encrypted,
          disk: {
            dbBytes: stats.dbBytes,
            walBytes: stats.walBytes,
            shmBytes: stats.shmBytes,
            blobsBytes: stats.blobsBytes,
          },
          counts: {
            memories: stats.memoryCount,
            chunks: stats.chunkCount,
            blobs: stats.blobCount,
            sessions: stats.sessionCount,
          },
          namespaces: stats.namespaces.map((n) => ({
            name: n.name,
            embedding_model: n.embeddingModel,
            embedding_dim: n.embeddingDim,
            quantization: n.quantization,
          })),
          budgets: [
            {
              label: "Database (vault.db + WAL)",
              usedBytes: stats.dbBytes + stats.walBytes + stats.shmBytes,
              limitBytes: 256 * 1024 * 1024,
            },
            {
              label: "Encrypted Blobs (blobs/)",
              usedBytes: stats.blobsBytes,
              limitBytes: 1024 * 1024 * 1024,
            },
          ],
        });
        return;
      }

      // Writable mode (allowWrite = true): compute overview directly from SQL + filesystem.
      const [counts] = await client.sql.query<{
        memories: number;
        chunks: number;
        blobs: number;
        sessions: number;
      }>(
        `SELECT
           (SELECT count(*) FROM memories WHERE deleted_at IS NULL) AS memories,
           (SELECT count(*) FROM memory_chunks WHERE deleted_at IS NULL) AS chunks,
           (SELECT count(*) FROM blobs WHERE deleted_at IS NULL) AS blobs,
           (SELECT count(*) FROM sessions WHERE deleted_at IS NULL) AS sessions`
      );
      const namespaces = await client.namespaces.list();
      const dbBytes = fileSizeOrZero(join(ctx.vaultDir, "vault.db"));
      const walBytes = fileSizeOrZero(join(ctx.vaultDir, "vault.db-wal"));
      const shmBytes = fileSizeOrZero(join(ctx.vaultDir, "vault.db-shm"));
      const blobsBytes = blobsDiskBytes(ctx.vaultDir);
      sendJson(res, 200, {
        allowWrite: ctx.allowWrite,
        encrypted: ctx.encrypted,
        disk: { dbBytes, walBytes, shmBytes, blobsBytes },
        counts: {
          memories: Number(counts?.memories ?? 0),
          chunks: Number(counts?.chunks ?? 0),
          blobs: Number(counts?.blobs ?? 0),
          sessions: Number(counts?.sessions ?? 0),
        },
        namespaces: namespaces.map((n) => ({
          name: n.name,
          embedding_model: n.embeddingModel,
          embedding_dim: n.embeddingDim,
          quantization: n.quantization,
        })),
        budgets: [
          {
            label: "Database (vault.db + WAL)",
            usedBytes: dbBytes + walBytes + shmBytes,
            limitBytes: 256 * 1024 * 1024,
          },
          {
            label: "Encrypted Blobs (blobs/)",
            usedBytes: blobsBytes,
            limitBytes: 1024 * 1024 * 1024,
          },
        ],
      });
      return;
    }

    if (route === "/api/tables") {
      const client = await ctx.getClient();
      if ("tables" in client) {
        sendJson(res, 200, await client.tables());
        return;
      }
      const tableRows = await client.sql.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC"
      );
      const tables = [];
      for (const row of tableRows) {
        const columns = await client.sql.query<{
          name: string;
          type: string;
          notnull: number;
          pk: number;
        }>('SELECT name, type, "notnull", pk FROM pragma_table_info(?) ORDER BY cid ASC', [row.name]);
        tables.push({
          name: row.name,
          columns: columns.map((c) => ({
            name: c.name,
            type: c.type,
            notnull: c.notnull !== 0,
            pk: c.pk,
          })),
        });
      }
      sendJson(res, 200, tables);
      return;
    }

    if (route === "/api/sql") {
      const body = await readJsonBody(req);
      if (typeof body.sql !== "string" || body.sql.trim() === "") {
        throw new HttpError(400, "Field 'sql' must be a non-empty string");
      }
      const params = parseSqlParams(body.params);
      const readOnly = isReadOnlySql(body.sql);
      if (!readOnly && !requireWrite(res, ctx.allowWrite)) {
        return;
      }

      const client = await ctx.getClient();
      if (!readOnly && "exec" in client.sql && !returnsRowsSql(body.sql)) {
        const result = await client.sql.exec(body.sql, params);
        sendJson(res, 200, {
          rows: [],
          changes: result.changes,
          lastInsertRowid: result.lastInsertRowid,
        });
        return;
      }

      const rows = await client.sql.query(body.sql, params);
      sendJson(res, 200, { rows });
      return;
    }

    if (route === "/api/memories") {
      const namespace = url.searchParams.get("namespace") || null;
      const tag = url.searchParams.get("tag") || null;
      const source = url.searchParams.get("source") || null;
      const includeDeletedRaw = url.searchParams.get("includeDeleted");
      const includeDeleted = includeDeletedRaw === "true" || includeDeletedRaw === "1" ? 1 : 0;
      const limit = parseIntParam(url.searchParams.get("limit"), DEFAULT_LIMIT, 1, MAX_LIMIT);
      const offset = parseIntParam(url.searchParams.get("offset"), 0, 0, Number.MAX_SAFE_INTEGER);

      const client = await ctx.getClient();
      const whereSql = `
        WHERE (?1 = 1 OR deleted_at IS NULL)
          AND (?2 IS NULL OR namespace = ?2)
          AND (?3 IS NULL OR source = ?3)
          AND (?4 IS NULL OR EXISTS(SELECT 1 FROM json_each(tags_json) WHERE value = ?4))`;
      const filterParams: SqlParam[] = [includeDeleted, namespace, source, tag];

      const [countRow] = await client.sql.query<{ total: number }>(
        `SELECT count(*) AS total FROM memories ${whereSql}`,
        filterParams
      );
      const rows = await client.sql.query<{
        id: string;
        namespace: string;
        content: string;
        tags_json: string;
        source: string | null;
        metadata_json: string;
        expires_at: number | null;
        created_at: number;
        updated_at: number;
        deleted_at: number | null;
        chunk_count: number;
      }>(
        `SELECT m.id, m.namespace, m.content, m.tags_json, m.source, m.metadata_json,
                m.expires_at, m.created_at, m.updated_at, m.deleted_at,
                (SELECT count(*) FROM memory_chunks c WHERE c.parent_id = m.id AND (?1 = 1 OR c.deleted_at IS NULL)) AS chunk_count
         FROM memories m
         ${whereSql}
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT ?5 OFFSET ?6`,
        [...filterParams, limit, offset]
      );

      sendJson(res, 200, {
        items: rows.map((r) => ({
          id: r.id,
          namespace: r.namespace,
          content: r.content,
          tags: parseJsonArray(r.tags_json),
          source: r.source,
          metadata: parseMetadata(r.metadata_json),
          expiresAt: r.expires_at,
          chunkCount: Number(r.chunk_count),
          createdAt: r.created_at,
          updatedAt: r.updated_at,
          deletedAt: r.deleted_at,
        })),
        total: Number(countRow?.total ?? 0),
      });
      return;
    }

    if (route === "/api/memories/:id") {
      const id = decodeIdSegment(path.slice("/api/memories/".length));
      if (!id) {
        sendJson(res, 400, { error: "Invalid memory ID" });
        return;
      }
      const client = await ctx.getClient();
      const [row] = await client.sql.query<{
        id: string;
        namespace: string;
        content: string;
        tags_json: string;
        source: string | null;
        metadata_json: string;
        expires_at: number | null;
        created_at: number;
        updated_at: number;
        deleted_at: number | null;
      }>(
        `SELECT id, namespace, content, tags_json, source, metadata_json,
                expires_at, created_at, updated_at, deleted_at
         FROM memories WHERE id = ?`,
        [id]
      );
      if (!row) {
        sendJson(res, 404, { error: "Memory not found" });
        return;
      }
      const chunks = await client.sql.query<{
        chunk_id: string;
        chunk_index: number;
        content: string;
        deleted_at: number | null;
      }>(
        `SELECT chunk_id, chunk_index, content, deleted_at
         FROM memory_chunks WHERE parent_id = ?
         ORDER BY chunk_index ASC`,
        [id]
      );
      sendJson(res, 200, {
        id: row.id,
        namespace: row.namespace,
        content: row.content,
        tags: parseJsonArray(row.tags_json),
        source: row.source,
        metadata: parseMetadata(row.metadata_json),
        expiresAt: row.expires_at,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        deletedAt: row.deleted_at,
        chunks: chunks.map((c) => ({
          id: c.chunk_id,
          chunkIndex: c.chunk_index,
          content: c.content,
          deletedAt: c.deleted_at,
        })),
      });
      return;
    }

    if (route === "/api/search") {
      const body = await readJsonBody(req);
      if (typeof body.query !== "string") {
        throw new HttpError(400, "Field 'query' must be a string");
      }
      const client = await ctx.getClient();
      const explicitNamespace =
        typeof body.namespace === "string" && body.namespace.trim() !== ""
          ? body.namespace.trim()
          : null;
      const k = typeof body.k === "number" ? body.k : 10;
      const hasEmbedder = ctx.embedder !== undefined;
      const requestedHybrid = hasEmbedder
        ? typeof body.hybrid === "boolean"
          ? body.hybrid
          : true
        : false;
      const requestedVectorOnly = hasEmbedder && body.vectorOnly === true;
      const r0 = typeof body.r0 === "number" ? body.r0 : 60;
      const vectorWeight = typeof body.w_vec === "number" ? body.w_vec : 0.6;
      const ftsWeight = typeof body.w_fts === "number" ? body.w_fts : 0.4;
      const rrf = { k: r0, vectorWeight, ftsWeight };
      const filter = {
        ...(Array.isArray(body.tags)
          ? { tags: body.tags.filter((t): t is string => typeof t === "string") }
          : {}),
        ...(typeof body.source === "string" && body.source ? { source: body.source } : {}),
      };
      const dedupeByParent =
        typeof body.dedupeByParent === "boolean" ? body.dedupeByParent : true;

      const formatHit = (h: Awaited<ReturnType<typeof client.memory.search>>[number], ns: string) => ({
        id: h.id,
        namespace: ns,
        content: h.parentContent ?? h.content,
        metadata: h.metadata,
        score: h.score,
        vectorScore: h.vectorScore ? h.vectorScore.distance : null,
        ftsScore: h.ftsScore ? h.ftsScore.bm25 : null,
        tags: h.tags,
        source: h.source,
        createdAt: h.createdAt,
        chunks: [
          {
            id: h.chunkId,
            chunkIndex: h.chunkIndex,
            content: h.content,
            bm25: h.ftsScore ? h.ftsScore.bm25 : null,
            ftsRank: h.ftsScore ? h.ftsScore.rank : null,
            vectorRank: h.vectorScore ? h.vectorScore.rank : null,
            distance: h.vectorScore ? h.vectorScore.distance : null,
            score: h.score,
          },
        ],
      });

      if (explicitNamespace !== null) {
        const hits = await client.memory.search(body.query, {
          namespace: explicitNamespace,
          k,
          hybrid: requestedHybrid,
          vectorOnly: requestedVectorOnly,
          dedupeByParent,
          includeParentContent: true,
          rrf,
          filter,
        });
        sendJson(
          res,
          200,
          hits.map((h) => formatHit(h, explicitNamespace))
        );
        return;
      }

      // Omitted namespace represents Studio's "All namespaces" selection.
      if (k <= 0) {
        sendJson(res, 200, []);
        return;
      }

      const namespaces = await client.namespaces.list();
      const perNamespaceK = Math.max(k * 4, 40);
      type SearchHit = Awaited<ReturnType<typeof client.memory.search>>[number];
      type Candidate = { hit: SearchHit; namespace: string; cosineDistance: number | null };
      const candidates: Candidate[] = [];
      for (const ns of namespaces) {
        const modelMatches =
          !hasEmbedder ||
          !ns.embeddingModel ||
          ns.embeddingModel === ctx.embedder?.modelId;
        if (!modelMatches && requestedVectorOnly) {
          continue;
        }
        const hits = await client.memory.search(body.query, {
          namespace: ns.name,
          k: perNamespaceK,
          hybrid: modelMatches ? requestedHybrid : false,
          vectorOnly: modelMatches ? requestedVectorOnly : false,
          // Apply the parent limit inside the SDK before it truncates this
          // namespace. Otherwise one long memory can consume every slot.
          dedupeByParent,
          includeParentContent: true,
          rrf,
          filter,
        });
        for (const hit of hits) {
          candidates.push({
            hit,
            namespace: ns.name,
            cosineDistance: hit.vectorScore
              ? toCosineDistance(hit.vectorScore.distance, ns.quantization, ns.embeddingDim)
              : null,
          });
        }
      }

      // Recompute global 1-based branch ranks across all namespaces before fusing.
      // Vector distances are first mapped onto a common cosine-distance scale because
      // namespaces may use different quantization modes (cosine / int8 L2 / Hamming).
      const vectorCandidates = candidates
        .filter((c) => c.cosineDistance !== null)
        .sort((a, b) => {
          const dDiff = a.cosineDistance! - b.cosineDistance!;
          if (dDiff !== 0) return dDiff;
          return a.hit.chunkId.localeCompare(b.hit.chunkId);
        });
      const vectorRanks = new Map<Candidate, number>();
      for (let i = 0; i < vectorCandidates.length; i++) {
        vectorRanks.set(vectorCandidates[i]!, i + 1);
      }

      const ftsCandidates = candidates
        .filter((c) => c.hit.ftsScore != null)
        .sort((a, b) => {
          const bDiff = a.hit.ftsScore!.bm25 - b.hit.ftsScore!.bm25;
          if (bDiff !== 0) return bDiff;
          return a.hit.chunkId.localeCompare(b.hit.chunkId);
        });
      const ftsRanks = new Map<Candidate, number>();
      for (let i = 0; i < ftsCandidates.length; i++) {
        ftsRanks.set(ftsCandidates[i]!, i + 1);
      }

      const merged = candidates.map((candidate) => {
        const vRank = vectorRanks.get(candidate) ?? null;
        const fRank = ftsRanks.get(candidate) ?? null;
        const score =
          (vRank !== null ? vectorWeight / (r0 + vRank) : 0) +
          (fRank !== null ? ftsWeight / (r0 + fRank) : 0);
        const updatedHit: SearchHit = {
          ...candidate.hit,
          score,
          vectorScore:
            candidate.hit.vectorScore && vRank !== null
              ? { ...candidate.hit.vectorScore, rank: vRank }
              : null,
          ftsScore:
            candidate.hit.ftsScore && fRank !== null
              ? { ...candidate.hit.ftsScore, rank: fRank }
              : null,
        };
        return formatHit(updatedHit, candidate.namespace);
      });

      merged.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
        const idCmp = a.id.localeCompare(b.id);
        if (idCmp !== 0) return idCmp;
        return a.chunks[0]!.id.localeCompare(b.chunks[0]!.id);
      });

      const results: typeof merged = [];
      const seenParents = new Set<string>();
      for (const hit of merged) {
        if (dedupeByParent) {
          if (seenParents.has(hit.id)) continue;
          seenParents.add(hit.id);
        }
        results.push(hit);
        if (results.length >= k) break;
      }

      sendJson(res, 200, results);
      return;
    }

    if (route === "/api/blobs") {
      const namespace = url.searchParams.get("namespace") || null;
      const limit = parseIntParam(url.searchParams.get("limit"), DEFAULT_LIMIT, 1, MAX_LIMIT);
      const offset = parseIntParam(url.searchParams.get("offset"), 0, 0, Number.MAX_SAFE_INTEGER);

      const client = await ctx.getClient();
      const [countRow] = await client.sql.query<{ total: number }>(
        "SELECT count(*) AS total FROM blobs WHERE deleted_at IS NULL AND (? IS NULL OR namespace = ?)",
        [namespace, namespace]
      );
      const items = await client.blobs.list({
        ...(namespace ? { namespace } : {}),
        limit,
        offset,
      });
      sendJson(res, 200, {
        items: items.map((b) => ({
          id: b.blobId,
          blobId: b.blobId,
          namespace: b.namespace,
          mime: b.mime,
          sizeBytes: b.sizeBytes,
          storedBytes: b.storedBytes,
          dedupRatio: b.sizeBytes > 0 ? Number((b.storedBytes / b.sizeBytes).toFixed(4)) : 1,
          metadata: b.metadata,
          createdAt: b.createdAt,
        })),
        total: Number(countRow?.total ?? 0),
      });
      return;
    }

    if (route === "/api/blobs/:id") {
      const id = decodeIdSegment(path.slice("/api/blobs/".length));
      if (!id) {
        sendJson(res, 400, { error: "Invalid blob ID" });
        return;
      }
      const client = await ctx.getClient();
      const stat = await client.blobs.stat(id);
      if (!stat) {
        sendJson(res, 404, { error: "Blob not found" });
        return;
      }
      const bytes = await client.blobs.get(id);
      if (!bytes) {
        sendJson(res, 404, { error: "Blob not found" });
        return;
      }
      res.writeHead(200, {
        "Content-Type": stat.mime || "application/octet-stream",
        "Content-Length": bytes.byteLength,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "no-store",
      });
      res.end(bytes);
      return;
    }

    if (route === "/api/sessions") {
      const namespace = url.searchParams.get("namespace") || null;
      const client = await ctx.getClient();
      const rows = await client.sql.query<{
        id: string;
        namespace: string;
        title: string | null;
        metadata_json: string;
        created_at: number;
        updated_at: number;
        checkpoint_count: number;
      }>(
        `SELECT s.id, s.namespace, s.title, s.metadata_json, s.created_at, s.updated_at,
                (SELECT count(*) FROM checkpoints c WHERE c.session_id = s.id AND c.deleted_at IS NULL) AS checkpoint_count
         FROM sessions s
         WHERE s.deleted_at IS NULL AND (? IS NULL OR s.namespace = ?)
         ORDER BY s.updated_at DESC, s.created_at DESC, s.id DESC`,
        [namespace, namespace]
      );
      sendJson(
        res,
        200,
        rows.map((s) => ({
          id: s.id,
          namespace: s.namespace,
          title: s.title,
          metadata: parseMetadata(s.metadata_json),
          checkpointCount: Number(s.checkpoint_count),
          createdAt: s.created_at,
          updatedAt: s.updated_at,
        }))
      );
      return;
    }

    if (route === "/api/sessions/:id/checkpoints") {
      const rawId = path.slice("/api/sessions/".length, -"/checkpoints".length);
      const id = decodeIdSegment(rawId);
      if (!id) {
        sendJson(res, 400, { error: "Invalid session ID" });
        return;
      }
      const client = await ctx.getClient();
      const session = await client.sessions.get(id);
      if (!session) {
        sendJson(res, 404, { error: "Session not found" });
        return;
      }
      const cps = await client.checkpoints.list(id);
      sendJson(
        res,
        200,
        cps.map((cp) => {
          const stateJson = JSON.stringify(cp.state);
          return {
            id: cp.id,
            sessionId: cp.sessionId,
            parent_cp_id: cp.parentCheckpointId,
            parentCpId: cp.parentCheckpointId,
            namespace: cp.namespace,
            step: cp.step,
            state: cp.state,
            state_json: stateJson,
            stateJson,
            created_at: cp.createdAt,
            createdAt: cp.createdAt,
          };
        })
      );
      return;
    }

    const missing: never = route;
    throw new Error(`Missing handler for ${missing}`);
  } catch (err) {
    const { status, message } = mapErrorStatus(err);
    if (!res.headersSent) {
      sendJson(res, status, { error: message });
    } else {
      res.end();
    }
  }
}

function parseJsonArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
