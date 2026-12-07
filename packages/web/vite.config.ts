import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The host serves this build from the same origin, so no dev proxy is needed
// for the packaged app. `vite dev` proxies /api to a running host on 4319.
export default defineConfig({
  plugins: [react()],
  build: { outDir: "dist", emptyOutDir: true },
  server: {
    proxy: { "/api": "http://127.0.0.1:4319", "/health": "http://127.0.0.1:4319" }
  }
});
