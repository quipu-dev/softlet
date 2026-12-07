import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Tests import workspace packages by name, so the aliases keep them running
// against source instead of a stale `dist/`.
export default defineConfig({
  resolve: {
    alias: {
      "@softlet/kernel": fileURLToPath(new URL("./packages/kernel/src/index.ts", import.meta.url)),
      "@softlet/planner": fileURLToPath(new URL("./packages/planner/src/index.ts", import.meta.url)),
      "@softlet/store": fileURLToPath(new URL("./packages/store/src/index.ts", import.meta.url))
    }
  },
  test: {
    environment: "node",
    include: [
      "packages/*/src/**/*.test.ts",
      "packages/*/src/**/*.test.tsx",
      "packages/*/test/**/*.test.ts",
      "apps/*/src/**/*.test.ts",
      "apps/*/src/**/*.test.tsx",
      "tests/**/*.test.ts"
    ]
  }
});
