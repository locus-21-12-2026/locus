import { httpEmbedder, type HttpOptions } from "./http.js";

const sizes = new Map([
  ["nomic-embed-text", 768],
  ["mxbai-embed-large", 1024],
  ["all-minilm", 384],
]);

export function createOllamaEmbedder({
  model, baseUrl = "http://127.0.0.1:11434", dimensions = sizes.get(model), fetch,
}: HttpOptions & { model: string }) {
  return httpEmbedder({
    modelId: `ollama:${model}`, dimensions, fetch, baseUrl,
    path: "/api/embed",
    body: input => ({ model, input }),
    vectors: response => response.embeddings,
  });
}
