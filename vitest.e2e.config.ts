import { defineConfig } from "vitest/config";

// The launcher restart test boots a temporary cell and needs a few seconds, so
// it is not part of `pnpm test` (which must run when the build is broken).
// `pnpm verify` runs it through `pnpm test:e2e`.
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/e2e/**/*.e2e.ts"],
    testTimeout: 180_000
  }
});
