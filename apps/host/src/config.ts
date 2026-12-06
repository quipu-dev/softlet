import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type ModelSettings = {
  apiKey: string;
  baseURL: string;
  model: string;
  source: string;
};

export function credentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.SOFTLET_CREDENTIALS ?? join(homedir(), ".config", "softlet", "credentials.env");
}

/** Minimal `KEY=value` parser: no interpolation, no export syntax, no quotes. */
export function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const index = line.indexOf("=");
    if (index <= 0) continue;
    values[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return values;
}

const DEFAULT_BASE_URL = "https://api.deepseek.com";
const DEFAULT_MODEL = "deepseek-v4-flash";

/**
 * Credentials never live in the repository: environment first, then the
 * per-user file written by the operator (mode 600).
 */
export function loadModelSettings(env: NodeJS.ProcessEnv = process.env): ModelSettings | undefined {
  const fromFile = existsSync(credentialsPath(env))
    ? parseEnvFile(readFileSync(credentialsPath(env), "utf8"))
    : {};

  const apiKey = env.DEEPSEEK_API_KEY ?? fromFile.DEEPSEEK_API_KEY;
  if (apiKey === undefined || apiKey === "") return undefined;

  return {
    apiKey,
    baseURL: env.DEEPSEEK_BASE_URL ?? fromFile.DEEPSEEK_BASE_URL ?? DEFAULT_BASE_URL,
    model: env.DEEPSEEK_MODEL ?? fromFile.DEEPSEEK_MODEL ?? DEFAULT_MODEL,
    source: env.DEEPSEEK_API_KEY === undefined ? "credentials file" : "environment"
  };
}

/**
 * Ask the provider which models it serves, so a renamed model surfaces at
 * startup instead of on the first chat turn.
 */
export async function discoverModel(
  settings: ModelSettings,
  timeoutMs = 5000
): Promise<{ model: string; available: string[] }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(`${settings.baseURL.replace(/\/$/, "")}/models`, {
      headers: { authorization: `Bearer ${settings.apiKey}` },
      signal: controller.signal
    });
    if (!response.ok) {
      throw new Error(`models endpoint returned ${response.status}`);
    }

    const body = (await response.json()) as { data?: { id?: string }[] };
    const available = (body.data ?? [])
      .map((item) => item.id)
      .filter((id): id is string => typeof id === "string");

    const chosen = available.includes(settings.model)
      ? settings.model
      : (available.find((id) => /chat|flash|pro/.test(id) && !/reason|vision|embed/.test(id)) ??
        settings.model);

    return { model: chosen, available };
  } finally {
    clearTimeout(timer);
  }
}
