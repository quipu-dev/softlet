import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Source-level tests: workspace aliases keep them running against source
// instead of a stale `dist/`. System tests live in `vitest.e2e.config.ts`.
export default defineConfig({
  resolve: {
    alias: {
      "@softlet/kernel": fileURLToPath(new URL("./packages/kernel/src/index.ts", import.meta.url)),
      "@softlet/planner": fileURLToPath(new URL("./packages/planner/src/index.ts", import.meta.url)),
      "@softlet/session": fileURLToPath(new URL("./packages/session/src/index.ts", import.meta.url)),
      "@softlet/shell": fileURLToPath(new URL("./packages/shell/src/index.ts", import.meta.url))
    }
  },
  test: {
    environment: "node",
    include: [
      "packages/*/src/**/*.test.ts",
      "packages/*/ui/**/*.test.ts",
      "tests/integration/**/*.test.ts",
      "tests/tools/**/*.test.ts"
    ]
  }
});
