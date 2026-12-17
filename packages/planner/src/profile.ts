/**
 * Provider-neutral model selection shared by hosts and cells.
 *
 * `provider` names an entry in the machine's `models.json`; the wire adapter is
 * the same DeepSeek-compatible one for every entry today. Keeping the id in the
 * profile is what lets a cell pin "which service" without knowing which SDK
 * speaks to it.
 */
export type ModelProvider = string;

/** Tri-state reasoning switch; `auto` leaves the provider default untouched. */
export type ReasoningMode = "auto" | "on" | "off";

/** DeepSeek-compatible thinking strength, passed as `reasoning_effort`. */
export type ReasoningEffort = "low" | "medium" | "high" | "max";

export type ModelProfile = {
  provider: ModelProvider;
  baseURL: string;
  model: string;
  reasoning: ReasoningMode;
  /**
   * Named environment variable (or `credentials.env` key) that holds the key.
   * The value never enters a profile or a tracked file.
   */
  apiKeyEnv?: string;
  /**
   * Optional request header that carries the conversation id, for routes that
   * route or cache by conversation (OpenCode Go uses `x-opencode-session`).
   */
  sessionHeader?: string;
  /** Only meaningful when reasoning is on or auto. */
  reasoningEffort?: ReasoningEffort;
  temperature?: number;
  maxOutputTokens?: number;
  /**
   * Context capacity the deployment declares for this route. The provider does
   * not report it, so an undeclared window means "unknown" — the shell then
   * shows the prompt size without a share of the window.
   */
  contextWindow?: number;
  /**
   * What the route accepts. Absent means both text and images, which is what
   * the shipped `deepseek-flash` route does; a text-only route declares
   * `["text"]` and receives stable placeholders instead of image parts.
   */
  inputModalities?: ModelInputModality[];
};

export type ModelInputModality = "text" | "image";

export const DEFAULT_MODEL_PROFILE: ModelProfile = {
  provider: "official",
  baseURL: "https://api.deepseek.com",
  model: "deepseek-flash",
  reasoning: "auto"
};

export type ProfileParseResult =
  | { ok: true; profile: ModelProfile }
  | { ok: false; errors: string[] };

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function numberInRange(value: unknown, min: number, max: number, label: string, errors: string[]): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    errors.push(`${label} 必须是 ${min}–${max} 之间的数字`);
    return undefined;
  }
  return value;
}

/** A provider id is a catalog key: lower-case words joined by hyphens. */
export function isProviderId(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
}

/** A credential name is an environment-variable-shaped identifier. */
export function isCredentialName(value: string): boolean {
  return /^[A-Z][A-Z0-9_]{0,127}$/.test(value);
}

/** A request header name: letters, digits and hyphens, at most 64 characters. */
export function isSessionHeader(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(value);
}

/**
 * Validate a complete profile. Partial bodies are merged with the current
 * profile by the caller; missing required fields are errors here.
 */
export function parseModelProfile(value: unknown): ProfileParseResult {
  const record = asRecord(value);
  const errors: string[] = [];

  const provider = typeof record.provider === "string" ? record.provider.trim() : "official";
  if (!isProviderId(provider)) errors.push("provider 必须是小写字母、数字和连字符，且以字母或数字开头");

  const baseURL = typeof record.baseURL === "string" ? record.baseURL.trim().replace(/\/+$/, "") : "";
  if (baseURL === "") {
    errors.push("baseURL 不能为空");
  } else {
    try {
      const url = new URL(baseURL);
      if (url.protocol !== "http:" && url.protocol !== "https:") errors.push("baseURL 必须是 http(s)");
    } catch {
      errors.push("baseURL 不是合法 URL");
    }
  }

  const model = typeof record.model === "string" ? record.model.trim() : "";
  if (model === "") errors.push("model 不能为空");
  else if (model.length > 128) errors.push("model 太长");

  const reasoning = record.reasoning ?? "auto";
  if (reasoning !== "auto" && reasoning !== "on" && reasoning !== "off") {
    errors.push("reasoning 必须是 auto / on / off");
  }

  const reasoningEffort = record.reasoningEffort;
  if (
    reasoningEffort !== undefined &&
    reasoningEffort !== "low" &&
    reasoningEffort !== "medium" &&
    reasoningEffort !== "high" &&
    reasoningEffort !== "max"
  ) {
    errors.push("reasoningEffort 必须是 low / medium / high / max");
  }

  const apiKeyEnv = record.apiKeyEnv;
  if (apiKeyEnv !== undefined) {
    if (typeof apiKeyEnv !== "string" || !isCredentialName(apiKeyEnv.trim())) {
      errors.push("apiKeyEnv 必须是形如 TENCENT_TOKENHUB_API_KEY 的变量名");
    }
  }

  const sessionHeader = record.sessionHeader;
  if (sessionHeader !== undefined) {
    if (typeof sessionHeader !== "string" || !isSessionHeader(sessionHeader.trim())) {
      errors.push("sessionHeader 必须是形如 x-opencode-session 的请求头名字");
    }
  }

  const temperature = numberInRange(record.temperature, 0, 2, "temperature", errors);
  const maxOutputTokens = numberInRange(record.maxOutputTokens, 1, 65536, "maxOutputTokens", errors);
  const contextWindow = numberInRange(record.contextWindow, 1, 10_000_000, "contextWindow", errors);

  let inputModalities: ModelInputModality[] | undefined;
  if (record.inputModalities !== undefined) {
    const value = record.inputModalities;
    if (!Array.isArray(value) || value.length === 0) {
      errors.push("inputModalities 必须是非空数组");
    } else if (value.some((entry) => entry !== "text" && entry !== "image")) {
      errors.push("inputModalities 只能包含 text 和 image");
    } else if (new Set(value).size !== value.length) {
      errors.push("inputModalities 不能重复");
    } else {
      inputModalities = value as ModelInputModality[];
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    profile: {
      provider,
      baseURL,
      model,
      reasoning: reasoning as ReasoningMode,
      ...(typeof apiKeyEnv === "string" ? { apiKeyEnv: apiKeyEnv.trim() } : {}),
      ...(typeof sessionHeader === "string" ? { sessionHeader: sessionHeader.trim() } : {}),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort: reasoningEffort as ReasoningEffort }),
      ...(temperature === undefined ? {} : { temperature }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens: Math.round(maxOutputTokens) }),
      ...(contextWindow === undefined ? {} : { contextWindow: Math.round(contextWindow) }),
      ...(inputModalities === undefined ? {} : { inputModalities })
    }
  };
}
