import { defineConfig } from "vitest/config";

// The copy → clean build → boot test needs a working toolchain and a few
// seconds, so it is not part of `pnpm test` (which must run when the build is
// broken). `pnpm verify` runs it through `pnpm test:e2e`.
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/e2e/**/*.e2e.ts"],
    testTimeout: 180_000,
    hookTimeout: 180_000,
    env: {
      // Spawned hosts would write and flush V8 caches while tests remove their
      // temporary trees; the cache is not part of these contract tests.
      NODE_DISABLE_COMPILE_CACHE: "1"
    }
  }
});
