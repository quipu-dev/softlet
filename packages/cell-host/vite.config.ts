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
    outDir: resolve(process.env.OUT_DIR ?? "dist", "shell"),
    emptyOutDir: true
  }
});
