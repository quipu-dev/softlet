import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { defineConfig } from "vite";

// The shell is served by the cell host from the artifact root, so the build
// goes to `<OUT_DIR>/shell` and every request falls back to index.html.
export default defineConfig({
  root: resolve(import.meta.dirname, "ui"),
  base: "/",
  plugins: [react()],
  build: {
    // Relative to this file, not to the shell that ran the build: a manual
    // `vite build` from anywhere must land in the same artifact root.
    outDir: process.env.OUT_DIR === undefined ? resolve(import.meta.dirname, "../../dist/cell-host/shell") : resolve(process.env.OUT_DIR, "shell"),
    emptyOutDir: true
  }
});
