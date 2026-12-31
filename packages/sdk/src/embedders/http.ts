import { LocusError } from "../errors.js";
import { validateVectors } from "./validate.js";
import type { Embedder } from "../types.js";

export interface HttpOptions {
  dimensions?: number;
  baseUrl?: string;
  fetch?: typeof fetch;
}

interface Adapter extends HttpOptions {
  modelId: string;
  baseUrl: string;
  path: string;
  headers?: Record<string, string>;
  body(texts: string[]): unknown;
  vectors(response: Record<string, unknown>): unknown;
}

export function httpEmbedder(adapter: Adapter): Embedder {
  const { modelId, dimensions, baseUrl, path, fetch: request = fetch } = adapter;
  if (!dimensions || !Number.isSafeInteger(dimensions) || dimensions < 1) {
    throw new TypeError(`Provide positive integer dimensions for ${modelId}`);
  }
  const url = baseUrl.replace(/\/+$/, "") + path;
  return {
    modelId,
    dimensions,
    async embed(texts) {
      if (!texts.length) return [];
      let response: Response;
      try {
        response = await request(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...adapter.headers },
          body: JSON.stringify(adapter.body(texts)),
          redirect: "error",
        });
      } catch {
        // URLs, transport errors and response excerpts can contain credentials.
        throw new LocusError("IO_ERROR", "Embedding request failed");
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new LocusError("IO_ERROR", `Embedding request returned HTTP ${response.status}`);
      }
      let data;
      try {
        data = await response.json();
      } catch {
        throw new LocusError("IO_ERROR", "Invalid embedding response");
      }
      return validateVectors(data && adapter.vectors(data), texts.length, dimensions);
    },
  };
}
