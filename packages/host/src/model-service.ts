import { createDeepSeekPlanner, createScriptPlanner, parseModelProfile, type ModelProfile } from "@softlet/planner";
import type { Planner } from "@softlet/kernel";
import {
  listModels,
  loadModelConfig,
  saveModelProfile,
  type KeySource,
  type LoadedModelConfig,
  type ProfileSource
} from "./config.js";

export type PlannerInfo = {
  kind: "ai" | "script";
  model?: string;
  source?: string;
  reasoning?: "auto" | "on" | "off";
};

export type ModelConfigView = {
  profile: ModelProfile;
  key: { configured: boolean; source?: KeySource };
  profileSource: ProfileSource;
  settingsFile: string;
  availableModels: string[];
  warning?: string;
};

export type ModelTestResult = {
  ok: boolean;
  model: string;
  models: string[];
  latencyMs?: number;
  error?: string;
};

/** The host swaps this implementation out for a stub in tests. */
export type ModelRuntime = {
  readonly planner: Planner;
  readonly info: PlannerInfo;
  config(): ModelConfigView;
  save(profile: unknown): Promise<ModelConfigView>;
  test(profile?: unknown): Promise<ModelTestResult>;
};

/**
 * Owns the model profile, the API key, and the planner built from them.
 *
 * The key is read-only from the host's perspective: it comes from the
 * environment or credentials.env and is never returned by config().
 */
export class ModelService implements ModelRuntime {
  readonly #env: NodeJS.ProcessEnv;
  readonly #fetch: typeof fetch;
  #loaded: LoadedModelConfig;
  #planner!: Planner;
  #info!: PlannerInfo;
  #available: string[] = [];
  #warning?: string;
  #transportWarning?: string;

  static async create(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Promise<ModelService> {
    const service = new ModelService(loadModelConfig(env), env, fetchImpl);
    await service.#refresh();
    return service;
  }

  private constructor(loaded: LoadedModelConfig, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch) {
    this.#loaded = loaded;
    this.#env = env;
    this.#fetch = fetchImpl;
    this.#warning = loaded.warning;
    this.#rebuild();
  }

  get planner(): Planner {
    return this.#planner;
  }

  get info(): PlannerInfo {
    return this.#info;
  }

  config(): ModelConfigView {
    const { profile, profileSource, settingsFile, apiKey, keySource } = this.#loaded;
    return {
      profile,
      key: { configured: apiKey !== undefined, ...(keySource === undefined ? {} : { source: keySource }) },
      profileSource,
      settingsFile,
      availableModels: this.#available,
      ...(this.#warning === undefined && this.#transportWarning === undefined
        ? {}
        : { warning: [this.#warning, this.#transportWarning].filter(Boolean).join("；") })
    };
  }

  async save(input: unknown): Promise<ModelConfigView> {
    const parsed = parseModelProfile(input);
    if (!parsed.ok) throw new Error(parsed.errors.join("；"));

    saveModelProfile(parsed.profile, this.#env);
    this.#loaded = {
      ...this.#loaded,
      profile: parsed.profile,
      profileSource: "settings file"
    };
    this.#warning = undefined;
    this.#transportWarning = undefined;
    this.#rebuild();
    return this.config();
  }

  async test(input?: unknown): Promise<ModelTestResult> {
    const current = this.#loaded.profile;
    let profile = current;

    if (input !== undefined) {
      const parsed = parseModelProfile(input);
      if (!parsed.ok) {
        return { ok: false, model: current.model, models: [], error: parsed.errors.join("；") };
      }
      profile = parsed.profile;
    }

    const apiKey = this.#loaded.apiKey;
    if (apiKey === undefined) {
      return { ok: false, model: profile.model, models: [], error: "未配置 DEEPSEEK_API_KEY" };
    }

    const started = Date.now();
    try {
      const models = await listModels(profile.baseURL, apiKey, { fetchImpl: this.#fetch, timeoutMs: 5000 });
      this.#available = models;
      this.#transportWarning = undefined;
      return {
        ok: true,
        model: profile.model,
        models,
        latencyMs: Date.now() - started
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#transportWarning = `模型列表获取失败：${message}`;
      return {
        ok: false,
        model: profile.model,
        models: [],
        latencyMs: Date.now() - started,
        error: message
      };
    }
  }

  async #refresh(): Promise<void> {
    const { apiKey, profile } = this.#loaded;
    if (apiKey === undefined) return;
    try {
      const models = await listModels(profile.baseURL, apiKey, { fetchImpl: this.#fetch, timeoutMs: 3000 });
      this.#available = models;
      this.#transportWarning = undefined;

      // A default or environment model that no longer exists would otherwise
      // fail every turn; settings-file choices are kept and only warned about.
      if (models.length > 0 && !models.includes(this.#loaded.profile.model)) {
        if (this.#loaded.profileSource === "settings file") {
          this.#transportWarning = `配置的模型 ${this.#loaded.profile.model} 不在服务端列表`;
        } else {
          const fallback = models.find((id) => /chat|flash|pro/.test(id) && !/reason|vision|embed/.test(id)) ?? models[0]!;
          this.#transportWarning = `模型 ${this.#loaded.profile.model} 不在服务端列表，已改用 ${fallback}`;
          this.#loaded = {
            ...this.#loaded,
            profile: { ...this.#loaded.profile, model: fallback }
          };
          this.#rebuild();
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#transportWarning = `模型列表获取失败：${message}`;
    }
  }

  #rebuild(): void {
    const { apiKey, keySource, profile } = this.#loaded;
    if (apiKey === undefined) {
      this.#planner = createScriptPlanner();
      this.#info = { kind: "script" };
      return;
    }

    this.#planner = createDeepSeekPlanner({
      apiKey,
      baseURL: profile.baseURL,
      model: profile.model,
      reasoning: profile.reasoning,
      ...(profile.temperature === undefined ? {} : { temperature: profile.temperature }),
      ...(profile.maxOutputTokens === undefined ? {} : { maxOutputTokens: profile.maxOutputTokens })
    });
    this.#info = {
      kind: "ai",
      model: profile.model,
      reasoning: profile.reasoning,
      ...(keySource === undefined ? {} : { source: keySource })
    };
  }
}
