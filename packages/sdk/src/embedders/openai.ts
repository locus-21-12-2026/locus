import { LocusError } from "../errors.js";
import { httpEmbedder, type HttpOptions } from "./http.js";

const sizes = new Map([
  ["text-embedding-3-small", 1536],
  ["text-embedding-3-large", 3072],
]);

export function createOpenAIEmbedder({
  apiKey, model = "text-embedding-3-small", baseUrl = "https://api.openai.com/v1",
  dimensions, fetch,
}: HttpOptions & { apiKey: string; model?: string }) {
  return httpEmbedder({
    modelId: `openai:${model}`, dimensions: dimensions ?? sizes.get(model), fetch, baseUrl,
    path: "/embeddings",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: input => ({ model, input, dimensions }),
    vectors({ data }) {
      if (!Array.isArray(data)) return;
      const ordered = new Array(data.length);
      for (const item of data) {
        const index = item?.index;
        if (!Number.isInteger(index) || index < 0 || index >= data.length || Object.hasOwn(ordered, index)) {
          throw new LocusError("IO_ERROR", "Invalid OpenAI embedding index");
        }
        ordered[index] = item.embedding;
      }
      return ordered;
    },
  });
}
