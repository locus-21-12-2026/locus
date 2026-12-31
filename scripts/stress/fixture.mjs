import { setTimeout as sleep } from "node:timers/promises";

export function configFor(path, key) {
  return {
    path, encryption: { key }, chunking: false, audit: false,
    embedder: {
      modelId: "stress-fixed", dimensions: 384,
      async embed(texts) {
        await sleep(5);
        return texts.map(text => {
          const vector = Array(384).fill(0);
          vector[Number(text.split(" ").at(-1)) % vector.length] = 1;
          return vector;
        });
      },
    },
  };
}
