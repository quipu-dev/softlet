import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEFAULT_MODEL_PROFILE,
  parseModelProfile,
  type ModelProfile
} from "@softlet/planner";

export type KeySource = "environment" | "credentials file";
export type ProfileSource = "settings file" | "environment" | "default";

export type LoadedModelConfig = {
  profile: ModelProfile;
  profileSource: ProfileSource;
  apiKey?: string;
  keySource?: KeySource;
  settingsFile: string;
  credentialsFile: string;
  warning?: string;
};

/** Legacy shape kept for the live scripts and /health compatibility. */
export type ModelSettings = {
  apiKey: string;
  baseURL: string;
  model: string;
  source: string;
};

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.SOFTLET_CONFIG_DIR ?? join(homedir(), ".config", "softlet");
}

export function credentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.SOFTLET_CREDENTIALS ?? join(configDir(env), "credentials.env");
}

export function settingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.SOFTLET_SETTINGS ?? join(configDir(env), "settings.json");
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

function readCredentials(env: NodeJS.ProcessEnv): {
  apiKey?: string;
  baseURL?: string;
  model?: string;
  keySource?: KeySource;
} {
  const file = credentialsPath(env);
  const fromFile = existsSync(file) ? parseEnvFile(readFileSync(file, "utf8")) : {};
  const apiKey = env.DEEPSEEK_API_KEY ?? fromFile.DEEPSEEK_API_KEY;
  const baseURL = env.DEEPSEEK_BASE_URL ?? fromFile.DEEPSEEK_BASE_URL;
  const model = env.DEEPSEEK_MODEL ?? fromFile.DEEPSEEK_MODEL;
  return {
    ...(apiKey === undefined || apiKey === "" ? {} : { apiKey }),
    ...(apiKey === undefined || apiKey === ""
      ? {}
      : { keySource: env.DEEPSEEK_API_KEY === undefined ? "credentials file" : "environment" }),
    ...(baseURL === undefined || baseURL === "" ? {} : { baseURL }),
    ...(model === undefined || model === "" ? {} : { model })
  };
}

/** Read `settings.json`; a malformed file degrades to defaults plus a warning. */
export function readStoredProfile(file: string): { profile?: ModelProfile; warning?: string } {
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { model?: unknown };
    if (parsed.model === undefined) return { warning: "settings.json 没有 model，已使用默认配置" };
    const result = parseModelProfile(parsed.model);
    if (!result.ok) return { warning: `settings.json 无效：${result.errors.join("；")}` };
    return { profile: result.profile };
  } catch (error) {
    return { warning: `settings.json 读取失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * Settings file owns the model profile once it exists; the credential file and
 * environment only supply the key (and legacy defaults when no settings file).
 */
export function loadModelConfig(env: NodeJS.ProcessEnv = process.env): LoadedModelConfig {
  const settingsFile = settingsPath(env);
  const credentialsFile = credentialsPath(env);
  const credentials = readCredentials(env);
  const stored = readStoredProfile(settingsFile);

  let profile: ModelProfile;
  let profileSource: ProfileSource;

  if (stored.profile !== undefined) {
    profile = stored.profile;
    profileSource = "settings file";
  } else {
    profile = {
      ...DEFAULT_MODEL_PROFILE,
      ...(credentials.baseURL === undefined ? {} : { baseURL: credentials.baseURL.replace(/\/+$/, "") }),
      ...(credentials.model === undefined ? {} : { model: credentials.model })
    };
    profileSource = credentials.baseURL === undefined && credentials.model === undefined ? "default" : "environment";
  }

  return {
    profile,
    profileSource,
    ...(credentials.apiKey === undefined ? {} : { apiKey: credentials.apiKey }),
    ...(credentials.keySource === undefined ? {} : { keySource: credentials.keySource }),
    settingsFile,
    credentialsFile,
    ...(stored.warning === undefined ? {} : { warning: stored.warning })
  };
}

/** Persist the profile atomically with owner-only permissions. */
export function saveModelProfile(profile: ModelProfile, env: NodeJS.ProcessEnv = process.env): string {
  const file = settingsPath(env);
  const directory = dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);

  const temporary = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  writeFileSync(temporary, `${JSON.stringify({ version: 1, model: profile }, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
  chmodSync(file, 0o600);
  return file;
}

export async function listModels(
  baseURL: string,
  apiKey: string,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {}
): Promise<string[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 5000);
  const fetchImpl = options.fetchImpl ?? fetch;

  try {
    const response = await fetchImpl(`${baseURL.replace(/\/+$/, "")}/models`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`models endpoint returned ${response.status}`);
    const body = (await response.json()) as { data?: { id?: unknown }[] };
    const seen: string[] = [];
    for (const item of body.data ?? []) {
      if (typeof item.id === "string" && item.id !== "" && !seen.includes(item.id)) seen.push(item.id);
    }
    return seen;
  } finally {
    clearTimeout(timer);
  }
}

/** Compatibility wrapper for scripts that only need the key and chosen model. */
export function loadModelSettings(env: NodeJS.ProcessEnv = process.env): ModelSettings | undefined {
  const loaded = loadModelConfig(env);
  if (loaded.apiKey === undefined) return undefined;
  return {
    apiKey: loaded.apiKey,
    baseURL: loaded.profile.baseURL,
    model: loaded.profile.model,
    source: loaded.keySource ?? "credentials file"
  };
}

/** Ask the provider which models it serves; the chosen model stays configured. */
export async function discoverModel(
  settings: ModelSettings,
  timeoutMs = 5000
): Promise<{ model: string; available: string[] }> {
  const available = await listModels(settings.baseURL, settings.apiKey, { timeoutMs });
  return { model: settings.model, available };
}
