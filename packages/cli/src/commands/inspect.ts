import { openReadOnlyLocus, type EncryptionConfig } from "@locus/sdk";

export async function inspect(path: string, encryption: EncryptionConfig, json: boolean) {
  const vault = await openReadOnlyLocus({ path, encryption });
  try {
    const stats = await vault.overview();
    if (json) return console.log(JSON.stringify(stats));
    console.log(`Vault ${path} (${stats.encrypted ? "encrypted" : "unencrypted"})
Database: ${stats.dbBytes} bytes, WAL: ${stats.walBytes} bytes
Blobs: ${stats.blobCount} (${stats.blobsBytes} bytes)
Memories: ${stats.memoryCount}, chunks: ${stats.chunkCount}
Sessions: ${stats.sessionCount}, checkpoints: ${stats.checkpointCount}
Namespaces: ${stats.namespaces.length}`);
    for (const ns of stats.namespaces) {
      console.log(`  ${ns.name}  ${ns.embeddingModel ?? "no model"}  dim=${ns.embeddingDim ?? "-"}  ${ns.quantization}`);
    }
  } finally {
    await vault.close();
  }
}
