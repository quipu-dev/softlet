#!/usr/bin/env node
/**
 * Build one package into the staging root the launcher hands over.
 *
 * `SKIP_SHELL=1` keeps the page bundle from the previous build (the launcher
 * only sets it when no UI input changed); the server half is still compiled.
 * `TSBUILDINFO` points TypeScript's incremental cache at a directory that
 * outlives the staging root, so an apply that touched one file only re-emits
 * that package's changed files.
 */
import { execFileSync } from "node:child_process";

const out = process.env.OUT_DIR ?? "dist";
const cache = process.env.TSBUILDINFO ?? `${out}/tsconfig.cell.tsbuildinfo`;

execFileSync(
  "tsc",
  ["-p", "tsconfig.cell.json", "--outDir", out, "--incremental", "--tsbuildinfoFile", cache],
  { stdio: "inherit" }
);

if (process.env.SKIP_SHELL === "1") {
  console.log("[cell-host] page bundle unchanged; keeping the previous shell artifact");
  process.exit(0);
}

execFileSync("vite", ["build"], { stdio: "inherit" });
