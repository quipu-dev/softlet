import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Tests import the kernel by package name, so the alias keeps them running
// against source instead of a stale `dist/`.
export default defineConfig({
  resolve: {
    alias: {
      "@softlet/kernel": fileURLToPath(new URL("./packages/kernel/src/index.ts", import.meta.url))
    }
  },
  test: {
    environment: "node",
    include: [
      "packages/*/src/**/*.test.ts",
      "apps/*/src/**/*.test.ts",
      "tests/**/*.test.ts"
    ]
  }
});
