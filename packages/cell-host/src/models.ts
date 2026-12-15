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

/**
 * Format id of the manifest vocabulary. Compared for equality only; never
 * ordered, never treated as a compatibility promise. A breaking change to the
 * field vocabulary mints a new id (ADR-ZG2KTHRQ) — `start.js` keeps the same
 * literal and a test holds the two together.
 */
export const MANIFEST_FORMAT = "01M9WJKG022D2QB71QA3JEESPX";

/** Lowercase UUID v4: the opaque identity of one cell. */
const CELL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type CellManifest = {
  /** Manifest format id this manifest claims. */
  format?: string;
  /** Individual identity, lowercase UUID v4. */
  id?: string;
  /** Mutable human label; may repeat and may change. */
  name: string;
  source?: string;
  out?: string;
  data?: string;
  runtime?: { entry?: string; port?: number };
  /** Read only to warn about the old shape; not written any more. */
  model?: Record<string, unknown>;
  /** Legacy field, adopted once as {@link MANIFEST_FORMAT}; never written. */
  manifestVersion?: number;
};

export function readManifest(file: string): CellManifest {
  return JSON.parse(readFileSync(file, "utf8")) as CellManifest;
}

/** The format a manifest claims; the legacy `manifestVersion: 2` is adopted once. */
export function manifestFormat(manifest: CellManifest): string | undefined {
  if (typeof manifest.format === "string" && manifest.format !== "") return manifest.format;
  if (manifest.manifestVersion === 2) return MANIFEST_FORMAT;
  return undefined;
}

export function hasCurrentManifestFormat(manifest: CellManifest): boolean {
  return manifestFormat(manifest) === MANIFEST_FORMAT;
}

export function isCellId(value: unknown): value is string {
  return typeof value === "string" && CELL_ID.test(value);
}

/** A port from JSON input: an integer in 1…65535, or the reasons it is not. */
export function parsePort(value: unknown): { ok: true; port: number } | { ok: false; errors: string[] } {
  const port = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof port !== "number" || !Number.isInteger(port)) return { ok: false, errors: ["端口必须是整数"] };
  if (port < 1 || port > 65535) return { ok: false, errors: ["端口必须在 1…65535 之间"] };
  return { ok: true, port };
}
