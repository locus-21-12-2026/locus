import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["stories/*.test.mjs"], environment: "node", testTimeout: 15000 },
});
