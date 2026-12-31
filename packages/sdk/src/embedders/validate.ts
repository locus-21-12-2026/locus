import { LocusError } from "../errors.js";

export function validateVectors(value: unknown, count: number, dimensions: number): number[][] {
  if (!Array.isArray(value) || value.length !== count) {
    throw new LocusError("IO_ERROR", `Embedding count mismatch: expected ${count}`);
  }
  for (const vector of value) {
    if (!Array.isArray(vector) || !vector.length || vector.length !== dimensions) {
      throw new LocusError("EMBEDDING_DIMENSION_MISMATCH",
        `Expected ${dimensions} dimensions per embedding`);
    }
    for (const component of vector) {
      if (!Number.isFinite(component)) throw new LocusError("IO_ERROR", "Embedder returned invalid values");
    }
  }
  return value;
}
