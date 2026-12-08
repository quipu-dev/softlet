/**
 * Model profile storage and provider probes.
 *
 * The profile lives in `agent.json` beside the cell's identity, so copying a
 * cell copies its model choice. The API key stays outside the folder.
 */
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  DEFAULT_MODEL_PROFILE,
  parseModelProfile,
  type ModelProfile
} from "@softlet/planner";

export type CellManifest = {
  manifestVersion?: number;
  name: string;
  version?: string;
  source?: string;
  out?: string;
  data?: string;
  runtime?: { entry?: string; port?: number };
  model?: Partial<ModelProfile>;
};

export type ModelTestResult = {
  ok: boolean;
  models: string[];
  latencyMs?: number;
  error?: string;
};

export function readManifest(file: string): CellManifest {
  return JSON.parse(readFileSync(file, "utf8")) as CellManifest;
}

/** Merge a partial manifest profile over the defaults, then validate it. */
export function resolveProfile(manifest: CellManifest): ModelProfile {
  const parsed = parseModelProfile({ ...DEFAULT_MODEL_PROFILE, ...(manifest.model ?? {}) });
  if (parsed.ok) return parsed.profile;
  console.warn(`[cell] invalid model profile in agent.json: ${parsed.errors.join("; ")}`);
  return DEFAULT_MODEL_PROFILE;
}

/**
 * Write the profile back into the manifest atomically. Other manifest fields
 * are read from disk first so an external edit is not silently reverted.
 */
export function writeManifestModel(file: string, profile: ModelProfile): void {
  patchManifest(file, (manifest) => ({ ...manifest, model: profile }));
}

/** Pin the port the manifest should start on; the next start honours it. */
export function writeManifestPort(file: string, port: number): void {
  patchManifest(file, (manifest) => ({ ...manifest, runtime: { ...manifest.runtime, port } }));
}

/** A port from JSON input: an integer in 1…65535, or the reasons it is not. */
export function parsePort(value: unknown): { ok: true; port: number } | { ok: false; errors: string[] } {
  const port = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof port !== "number" || !Number.isInteger(port)) return { ok: false, errors: ["端口必须是整数"] };
  if (port < 1 || port > 65535) return { ok: false, errors: ["端口必须在 1…65535 之间"] };
  return { ok: true, port };
}

/** Read → patch → write beside the original → rename. The single write path. */
function patchManifest(file: string, patch: (manifest: CellManifest) => CellManifest): void {
  const manifest = readManifest(file);
  const temporary = join(
    dirname(file),
    `.${basename(file)}.tmp-${process.pid}-${Date.now().toString(36)}`
  );
  try {
    writeFileSync(temporary, `${JSON.stringify(patch(manifest), null, 2)}\n`);
    renameSync(temporary, file);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // The temporary file may not exist; the original error is the useful one.
    }
    throw error;
  }
}

/** Ask the provider which models it serves. */
export async function listModels(
  baseURL: string,
  apiKey: string,
  timeoutMs = 5000
): Promise<string[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${baseURL.replace(/\/+$/, "")}/models`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`models endpoint returned ${response.status}`);
    const body = (await response.json()) as { data?: { id?: unknown }[] };
    const seen: string[] = [];
    for (const item of body.data ?? []) {
      if (typeof item.id === "string" && item.id !== "" && !seen.includes(item.id)) {
        seen.push(item.id);
      }
    }
    return seen;
  } finally {
    clearTimeout(timer);
  }
}
