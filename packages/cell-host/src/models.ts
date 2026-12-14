/**
 * The cell manifest and port parsing.
 *
 * `agent.json` owns identity and the entry contract; the port and model profile
 * live in the gitignored `config.json` (see config.ts). The API key stays
 * outside the folder.
 *
 * There is no provider probe here: the settings page used to offer a "test
 * connection" button, and it went away with the rest of that section. A wrong
 * baseURL or key now shows up as `config.error` after the save (ADR-AR9DRZFD).
 */
import { readFileSync } from "node:fs";

export type CellManifest = {
  manifestVersion?: number;
  name: string;
  version?: string;
  source?: string;
  out?: string;
  data?: string;
  runtime?: { entry?: string; port?: number };
  /** Read only to warn about the old shape; not written any more. */
  model?: Record<string, unknown>;
};

export function readManifest(file: string): CellManifest {
  return JSON.parse(readFileSync(file, "utf8")) as CellManifest;
}

/** A port from JSON input: an integer in 1…65535, or the reasons it is not. */
export function parsePort(value: unknown): { ok: true; port: number } | { ok: false; errors: string[] } {
  const port = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof port !== "number" || !Number.isInteger(port)) return { ok: false, errors: ["端口必须是整数"] };
  if (port < 1 || port > 65535) return { ok: false, errors: ["端口必须在 1…65535 之间"] };
  return { ok: true, port };
}
