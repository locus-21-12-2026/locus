import { httpEmbedder, type HttpOptions } from "./http.js";

export function createGeminiEmbedder({
  apiKey, model = "text-embedding-004",
  baseUrl = "https://generativelanguage.googleapis.com/v1beta", dimensions, fetch,
}: HttpOptions & { apiKey: string; model?: string }) {
  return httpEmbedder({
    modelId: `gemini:${model}`, fetch, baseUrl,
    dimensions: dimensions ?? (model === "text-embedding-004" ? 768 : undefined),
    path: `/models/${encodeURIComponent(model)}:batchEmbedContents`,
    headers: { "x-goog-api-key": apiKey },
    body: texts => ({
      requests: texts.map(text => ({
        model: `models/${model}`,
        content: { parts: [{ text }] },
        outputDimensionality: dimensions,
      })),
    }),
    vectors: ({ embeddings }) =>
      Array.isArray(embeddings) ? embeddings.map(item => item?.values) : undefined,
  });
}
