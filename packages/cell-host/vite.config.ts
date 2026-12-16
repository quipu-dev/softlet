import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { defineConfig } from "vite";

// The shell is served by the cell host from the artifact root, so the build
// goes to `<OUT_DIR>/shell` and every request falls back to index.html.
//
// `manifest: true` names the built entry and its CSS, so the host can hand a
// page the asset URLs of the generation that serves it (`/api/ui`). Every
// dependency lands in a stable `vendor` chunk: the page hot-updates itself by
// importing a new entry chunk with the same shared React instance, which stays
// the same module only while its URL does not change.
export default defineConfig({
  root: resolve(import.meta.dirname, "ui"),
  base: "/",
  plugins: [react()],
  // The shell is a source package: the page bundles it, so the browser keeps
  // one artifact and one React. TypeScript resolves the same specifier through
  // `tsconfig.ui.json` paths.
  resolve: {
    alias: {
      "@softlet/shell": resolve(import.meta.dirname, "../shell/src/index.ts")
    }
  },
  // The source package lives outside the Vite root; allow the workspace.
  server: {
    fs: {
      allow: [resolve(import.meta.dirname, "../..")]
    },
    // `pnpm dev:shell` runs on its own port; the host keeps the cell's API.
    proxy: {
      "/api": "http://127.0.0.1:4319",
      "/health": "http://127.0.0.1:4319"
    }
  },
  build: {
    // Relative to this file, not to the shell that ran the build: a manual
    // `vite build` from anywhere must land in the same artifact root.
    outDir: process.env.OUT_DIR === undefined ? resolve(import.meta.dirname, "../../dist/cell-host/shell") : resolve(process.env.OUT_DIR, "shell"),
    emptyOutDir: true,
    manifest: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          return id.includes("/node_modules/") ? "vendor" : undefined;
        }
      }
    }
  }
});
