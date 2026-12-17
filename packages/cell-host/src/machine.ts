/**
 * Machine-level model catalog and default selection.
 *
 * `~/.config/softlet/models.json` names services, their key variable and the
 * models they serve; `settings.json` picks the default one. Both are outside
 * every cell on purpose: a cell that pins nothing follows this machine, and a
 * child cell copied with `cell:new` therefore starts on the same route.
 *
 * No secret lives here. A provider names the variable that holds its key; the
 * value stays in the environment or `credentials.env`.
 */
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  isCredentialName,
  isProviderId,
  isSessionHeader,
  parseModelProfile,
  type ModelInputModality,
  type ModelProfile,
  type ReasoningEffort,
  type ReasoningMode
} from "@softlet/planner";
import { readJsonObject, writeJsonAtomic } from "./json-store.js";

export type ThinkingLevel = "auto" | "off" | "low" | "medium" | "high" | "max";

export type MachineModel = {
  id: string;
  name?: string;
  /** Whether the model supports DeepSeek-style thinking. */
  reasoning?: boolean;
  inputModalities?: ModelInputModality[];
  contextWindow?: number;
  maxOutputTokens?: number;
};

export type MachineProvider = {
  id: string;
  name?: string;
  baseURL: string;
  apiKeyEnv: string;
  sessionHeader?: string;
  models: MachineModel[];
};

export type MachineCatalog = {
  providers: MachineProvider[];
  errors: string[];
  file: string;
};

export type MachineSettings = {
  defaultProvider: string;
  defaultModel: string;
  defaultThinkingLevel?: ThinkingLevel;
};

export type MachineDefault = {
  profile?: ModelProfile;
  settings?: MachineSettings;
  error?: string;
};

export type MachineFiles = {
  dir: string;
  models: string;
  settings: string;
  credentials: string;
};

const LEVELS: readonly ThinkingLevel[] = ["auto", "off", "low", "medium", "high", "max"];
const EFFORTS: readonly ReasoningEffort[] = ["low", "medium", "high", "max"];

/** The directory the three machine files live in; tests override it. */
export function configHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.SOFTLET_CONFIG_HOME;
  if (typeof override === "string" && override !== "") return override;
  return join(homedir(), ".config", "softlet");
}

export function machineFiles(home = configHome()): MachineFiles {
  return {
    dir: home,
    models: join(home, "models.json"),
    settings: join(home, "settings.json"),
    credentials: join(home, "credentials.env")
  };
}

/** `credentials.env` may be overridden alone for the probe and smoke tools. */
export function credentialsFile(home = configHome()): string {
  const override = process.env.SOFTLET_CREDENTIALS;
  if (typeof override === "string" && override !== "") return override;
  return machineFiles(home).credentials;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function trimmed(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function validBaseURL(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const baseURL = value.trim().replace(/\/+$/, "");
  if (baseURL === "") return undefined;
  try {
    const url = new URL(baseURL);
    return url.protocol === "http:" || url.protocol === "https:" ? baseURL : undefined;
  } catch {
    return undefined;
  }
}

function numberInRange(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max
    ? Math.round(value)
    : undefined;
}

function modalitiesOf(value: unknown): ModelInputModality[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  if (value.some((entry) => entry !== "text" && entry !== "image")) return undefined;
  if (new Set(value).size !== value.length) return undefined;
  return value as ModelInputModality[];
}

/**
 * Read and validate the catalog. One bad provider or model is reported and
 * skipped; the rest stay usable, so a typo in an unrelated entry does not take
 * the whole machine down.
 */
export function readCatalog(home = configHome()): MachineCatalog {
  const file = machineFiles(home).models;
  const read = readJsonObject(file);
  if (!read.ok) {
    return { providers: [], errors: read.missing ? [] : [`models.json: ${read.error}`], file };
  }
  const errors: string[] = [];
  const providersRaw = read.value.providers;
  if (!isRecord(providersRaw)) {
    return { providers: [], errors: ["models.json: providers 必须是对象"], file };
  }

  const providers: MachineProvider[] = [];
  for (const [id, raw] of Object.entries(providersRaw)) {
    if (!isProviderId(id)) {
      errors.push(`models.json: provider id ${JSON.stringify(id)} 不合法`);
      continue;
    }
    if (!isRecord(raw)) {
      errors.push(`models.json: providers.${id} 必须是对象`);
      continue;
    }
    const baseURL = validBaseURL(raw.baseURL);
    if (baseURL === undefined) {
      errors.push(`models.json: providers.${id}.baseURL 不是合法的 http(s) URL`);
      continue;
    }
    const apiKeyEnv = trimmed(raw.apiKeyEnv);
    if (apiKeyEnv === undefined || !isCredentialName(apiKeyEnv)) {
      errors.push(`models.json: providers.${id}.apiKeyEnv 必须是形如 TENCENT_TOKENHUB_API_KEY 的变量名`);
      continue;
    }
    const sessionHeader = trimmed(raw.sessionHeader);
    if (raw.sessionHeader !== undefined && (sessionHeader === undefined || !isSessionHeader(sessionHeader))) {
      errors.push(`models.json: providers.${id}.sessionHeader 必须是形如 x-opencode-session 的请求头名字`);
      continue;
    }
    const modelsRaw = raw.models;
    if (!Array.isArray(modelsRaw) || modelsRaw.length === 0) {
      errors.push(`models.json: providers.${id}.models 必须是非空数组`);
      continue;
    }

    const models: MachineModel[] = [];
    const seen = new Set<string>();
    for (const entry of modelsRaw) {
      if (!isRecord(entry)) {
        errors.push(`models.json: providers.${id}.models 里有一项不是对象`);
        continue;
      }
      const modelId = trimmed(entry.id);
      if (modelId === undefined || modelId.length > 128) {
        errors.push(`models.json: providers.${id} 里有一个 model id 缺失或太长`);
        continue;
      }
      if (seen.has(modelId)) {
        errors.push(`models.json: providers.${id}.models 里 ${modelId} 重复`);
        continue;
      }
      const name = trimmed(entry.name);
      const reasoning = entry.reasoning;
      if (reasoning !== undefined && typeof reasoning !== "boolean") {
        errors.push(`models.json: providers.${id}.models.${modelId}.reasoning 必须是布尔值`);
        continue;
      }
      const inputModalities = entry.inputModalities === undefined ? undefined : modalitiesOf(entry.inputModalities);
      if (entry.inputModalities !== undefined && inputModalities === undefined) {
        errors.push(`models.json: providers.${id}.models.${modelId}.inputModalities 只能是 text/image 数组`);
        continue;
      }
      const contextWindow = entry.contextWindow === undefined
        ? undefined
        : numberInRange(entry.contextWindow, 1, 10_000_000);
      if (entry.contextWindow !== undefined && contextWindow === undefined) {
        errors.push(`models.json: providers.${id}.models.${modelId}.contextWindow 越界`);
        continue;
      }
      const maxOutputTokens = entry.maxOutputTokens === undefined
        ? undefined
        : numberInRange(entry.maxOutputTokens, 1, 65536);
      if (entry.maxOutputTokens !== undefined && maxOutputTokens === undefined) {
        errors.push(`models.json: providers.${id}.models.${modelId}.maxOutputTokens 越界`);
        continue;
      }
      seen.add(modelId);
      models.push({
        id: modelId,
        ...(name === undefined ? {} : { name }),
        ...(reasoning === undefined ? {} : { reasoning }),
        ...(inputModalities === undefined ? {} : { inputModalities }),
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(maxOutputTokens === undefined ? {} : { maxOutputTokens })
      });
    }
    if (models.length === 0) continue;
    const name = trimmed(raw.name);
    providers.push({
      id,
      ...(name === undefined ? {} : { name }),
      baseURL,
      apiKeyEnv,
      ...(sessionHeader === undefined ? {} : { sessionHeader }),
      models
    });
  }

  return { providers, errors, file };
}

export function readSettings(home = configHome()): {
  settings?: MachineSettings;
  raw?: Record<string, unknown>;
  error?: string;
} {
  const file = machineFiles(home).settings;
  const read = readJsonObject(file);
  if (!read.ok) {
    return read.missing ? {} : { error: `settings.json: ${read.error}` };
  }
  const provider = trimmed(read.value.defaultProvider);
  const model = trimmed(read.value.defaultModel);
  if (provider === undefined) return { error: "settings.json: defaultProvider 缺失" };
  if (model === undefined) return { error: "settings.json: defaultModel 缺失" };
  const levelRaw = read.value.defaultThinkingLevel;
  if (levelRaw !== undefined && !LEVELS.includes(levelRaw as ThinkingLevel)) {
    return { error: "settings.json: defaultThinkingLevel 必须是 auto/off/low/medium/high/max" };
  }
  return {
    settings: {
      defaultProvider: provider,
      defaultModel: model,
      ...(levelRaw === undefined ? {} : { defaultThinkingLevel: levelRaw as ThinkingLevel })
    },
    raw: read.value
  };
}

/** Compose the runtime profile from one provider, one model and a thinking level. */
export function buildProfile(
  provider: MachineProvider,
  model: MachineModel,
  level: ThinkingLevel = "auto"
): ModelProfile {
  const effort = EFFORTS.includes(level as ReasoningEffort) ? (level as ReasoningEffort) : undefined;
  const reasoning: ReasoningMode =
    model.reasoning === false ? "auto" : level === "off" ? "off" : effort === undefined ? "auto" : "on";
  return {
    provider: provider.id,
    baseURL: provider.baseURL,
    model: model.id,
    reasoning,
    ...(effort === undefined || reasoning !== "on" ? {} : { reasoningEffort: effort }),
    apiKeyEnv: provider.apiKeyEnv,
    ...(provider.sessionHeader === undefined ? {} : { sessionHeader: provider.sessionHeader }),
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
    ...(model.inputModalities === undefined ? {} : { inputModalities: model.inputModalities })
  };
}

export type SelectionCheck =
  | { ok: true; profile: ModelProfile; provider: MachineProvider; model: MachineModel }
  | { ok: false; errors: string[] };

/** Validate a provider/model/level choice against the catalog. */
export function checkSelection(
  catalog: MachineCatalog,
  choice: { provider?: unknown; model?: unknown; thinkingLevel?: unknown }
): SelectionCheck {
  const providerId = trimmed(choice.provider);
  const modelId = trimmed(choice.model);
  const errors: string[] = [];
  if (providerId === undefined) errors.push("provider 不能为空");
  if (modelId === undefined) errors.push("model 不能为空");
  const level = choice.thinkingLevel;
  if (level !== undefined && !LEVELS.includes(level as ThinkingLevel)) {
    errors.push("thinkingLevel 必须是 auto/off/low/medium/high/max");
  }
  if (errors.length > 0) return { ok: false, errors };

  const provider = catalog.providers.find((entry) => entry.id === providerId);
  if (provider === undefined) {
    return { ok: false, errors: [`models.json 里没有 provider ${String(providerId)}`] };
  }
  const model = provider.models.find((entry) => entry.id === modelId);
  if (model === undefined) {
    return { ok: false, errors: [`provider ${provider.id} 里没有 model ${String(modelId)}`] };
  }
  const profile = buildProfile(provider, model, (level as ThinkingLevel | undefined) ?? "auto");
  const parsed = parseModelProfile(profile);
  if (!parsed.ok) return { ok: false, errors: parsed.errors };
  return { ok: true, profile: parsed.profile, provider, model };
}

/**
 * Resolve the machine default. Missing files mean "no default" (the code
 * default applies); a present but invalid selection is an error the host must
 * surface, never a silent fallback to the official endpoint.
 */
export function readMachineDefault(home = configHome()): MachineDefault {
  const settingsRead = readSettings(home);
  if (settingsRead.error !== undefined) return { error: settingsRead.error };
  if (settingsRead.settings === undefined) return {};

  const catalog = readCatalog(home);
  const checked = checkSelection(catalog, {
    provider: settingsRead.settings.defaultProvider,
    model: settingsRead.settings.defaultModel,
    ...(settingsRead.settings.defaultThinkingLevel === undefined
      ? {}
      : { thinkingLevel: settingsRead.settings.defaultThinkingLevel })
  });
  if (!checked.ok) {
    const errors = [...catalog.errors, ...checked.errors];
    return { settings: settingsRead.settings, error: errors.join("；") };
  }
  // An unrelated bad provider is reported by /api/catalog; it must not take a
  // valid selected default down with it.
  return { profile: checked.profile, settings: settingsRead.settings };
}

/** Write the three default fields, preserving everything else in the file. */
export function writeMachineSettings(
  home: string,
  choice: { provider: string; model: string; thinkingLevel?: ThinkingLevel }
): void {
  const file = machineFiles(home).settings;
  const read = readJsonObject(file);
  if (!read.ok && !read.missing) {
    throw new Error(`settings.json: ${read.error}`);
  }
  const next = read.ok ? { ...read.value } : {};
  next.defaultProvider = choice.provider;
  next.defaultModel = choice.model;
  if (choice.thinkingLevel === undefined) delete next.defaultThinkingLevel;
  else next.defaultThinkingLevel = choice.thinkingLevel;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeJsonAtomic(file, next, 0o600);
}
