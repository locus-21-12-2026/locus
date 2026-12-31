import type { ChunkOptions, LocusConfig } from "./types.js";

/** Resolve callbacks before entering the native write transaction. */
export async function resolveChunks(
  content: string,
  chunking: LocusConfig["chunking"],
  defaultRustChunker: (text: string, options?: ChunkOptions) => string[] | Promise<string[]>,
): Promise<string[]> {
  if (chunking === false) return [content];
  const chunks = typeof chunking === "function"
    ? await chunking(content)
    : await defaultRustChunker(content, chunking === true ? undefined : chunking);
  if (!Array.isArray(chunks) || !chunks.length) {
    throw new TypeError("Chunker must return a non-empty array of strings");
  }
  for (const chunk of chunks) {
    if (typeof chunk !== "string") throw new TypeError("Each chunk must be a string");
  }
  return chunks;
}
