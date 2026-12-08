/**
 * The cell manifest and provider probes.
 *
 * `agent.json` owns identity and the entry contract; the port and model profile
 * live in the gitignored `config.json` (see config.ts). The API key stays
 * outside the folder.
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

export type ModelTestResult = {
  ok: boolean;
  models: string[];
  latencyMs?: number;
  error?: string;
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
