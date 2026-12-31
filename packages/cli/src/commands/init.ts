import { writeFile } from "node:fs/promises";
import { createLocus, type EncryptionConfig } from "@locus/sdk";

export async function init(path: string, encryption: EncryptionConfig) {
  const vault = await createLocus({ path, encryption });
  await vault.close();
  try {
    await writeFile("locus.config.ts", "// Set embedder here to enable vector search in Local Studio.\nexport default {};\n", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  console.log(`Initialized vault at ${path}`);
}
