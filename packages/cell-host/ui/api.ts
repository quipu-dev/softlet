/** The optional HTTP surface a cell offers. Nothing here is a platform protocol. */

export type Health = {
  ok: boolean;
  cell: string;
  version: string;
  planner: string;
  model?: string;
  provider?: string;
  baseURL?: string;
  modelSource?: "cell" | "machine" | "code";
  key: "configured" | "missing";
  keyName?: string;
  error?: string;
  tools: string[];
  revision?: number;
  /** The current session has an active turn. */
  running?: boolean;
  /** Every session with an active turn; a client can show all of them. */
  runningSessions?: string[];
  turns?: Array<{ sessionId: string; turnId: string; startedAt: string }>;
  /** Identifies the serving process; a change means a new generation. */
  bootId?: string;
};

export type ModelProvider = string;
export type ReasoningMode = "auto" | "on" | "off";
export type ReasoningEffort = "low" | "medium" | "high" | "max";
/** The level `settings.json` accepts; `on` is a per-cell override, not a default. */
export type ThinkingLevel = "auto" | "off" | "low" | "medium" | "high" | "max";
/** What a model accepts besides text. Omitted means the host assumes images work. */
export type ModelInputModality = "text" | "image";

export type ModelProfile = {
  provider: ModelProvider;
  baseURL: string;
  model: string;
  reasoning: ReasoningMode;
  /** Variable name, never the value. */
  apiKeyEnv?: string;
  reasoningEffort?: ReasoningEffort;
  temperature?: number;
  maxOutputTokens?: number;
  /** Declared context capacity; the provider never reports it. */
  contextWindow?: number;
  /** Inputs the model accepts; a text-only route gets image placeholders. */
  inputModalities?: ModelInputModality[];
};

export type KeyState = {
  status: "configured" | "missing";
  source: "env" | "file" | "none";
  name?: string;
  message?: string;
};

export type Defaults = {
  provider: string;
  model: string;
  thinkingLevel?: ThinkingLevel;
};

export type CatalogModel = {
  id: string;
  name?: string;
  reasoning?: boolean;
  inputModalities?: ModelInputModality[];
  contextWindow?: number;
  maxOutputTokens?: number;
};

export type CatalogProvider = {
  id: string;
  name?: string;
  baseURL: string;
  apiKeyEnv: string;
  key: { status: "configured" | "missing"; source: "env" | "file" | "none"; name?: string };
  models: CatalogModel[];
};

export type Catalog = {
  providers: CatalogProvider[];
  default?: Defaults;
  error?: string;
};

export type ModelTestResult = {
  ok: boolean;
  models: string[];
  latencyMs?: number;
  error?: string;
  keyName?: string;
  message?: string;
};

export type Config = {
  name: string;
  version: string;
  profile: ModelProfile;
  modelSource: "cell" | "machine" | "code";
  key: KeyState;
  defaults?: Defaults;
  /** Present when the machine default or the cell pin cannot be used. */
  error?: string;
  /** The port pinned in `agent.json`, when one is. */
  port?: number;
  /** Port this process is listening on right now. */
  actualPort?: number;
  /** Context capacity of the active model, when this cell declares one. */
  contextWindow?: number;
  revision?: number;
  /** The system prompt this session froze, and whether the files moved since. */
  system?: { hash?: string; frozenAt?: number; stale?: boolean };
};

export type SessionState = "ok" | "unreadable-format" | "unreadable-header";

export type SessionSummary = {
  id: string;
  /** `ok` is the only state this page can open; the others are reported as-is. */
  state: SessionState;
  /** The format id from the header, when the header was readable at all. */
  format?: string;
  title?: string;
  createdAt?: number;
  records?: number;
  running?: boolean;
};

export type JobStatus = "running" | "stopping" | "exited" | "stopped" | "failed";
export type JobOrigin = "job" | "shell";

/** One host-owned background process, as the page sees it. */
export type JobSummary = {
  id: string;
  command: string;
  origin: JobOrigin;
  sessionId: string;
  turnId?: string;
  status: JobStatus;
  pid: number | null;
  startedAt: number;
  endedAt?: number;
  exitCode?: number;
  signal?: string | null;
  bytes: number;
};

export type JobsSnapshot = {
  /** How long a shell may hold the turn before it becomes a job here. */
  foregroundSeconds: number;
  jobs: JobSummary[];
};

export type JobOutput = {
  offset: number;
  next: number;
  bytes: number;
  text: string;
  truncated: boolean;
};

/** A picture stored in the cell, addressed by content. */
export type ToolImage =
  | { id: string; mediaType: string; width?: number; height?: number }
  | { path: string; mime: string };

/** One model call's provider-reported usage; every bucket is optional. */
export type UsageNumbers = {
  /** Prompt tokens, cache traffic included. */
  input?: number;
  /** Completion tokens, reasoning included. */
  output?: number;
  total?: number;
  cacheRead?: number;
  cacheWrite?: number;
  uncached?: number;
  reasoning?: number;
  /** The adapter estimated this sample; the provider did not report it. */
  estimated?: boolean;
  /** Model that produced the sample, when recorded. */
  model?: string;
};

export type Item =
  | { kind: "user"; text: string; images?: ToolImage[]; time?: number }
  | {
      kind: "assistant";
      text: string;
      time?: number;
      /** Text that no finished message took over: a draft, possibly interrupted. */
      draft?: boolean;
      /** Written after `turn/resume`, i.e. continuing a draft above it. */
      resumed?: boolean;
    }
  | { kind: "thinking"; text: string; time?: number }
  | { kind: "tool"; phase: "call"; name: string; arguments: unknown; toolCallId?: string; time?: number }
  | { kind: "tool"; phase: "output"; name: string; text: string; toolCallId?: string; time?: number }
  | {
      kind: "tool";
      phase: "result";
      name: string;
      ok: boolean;
      preview: string;
      /** The call this result answers; absent in sessions written before it was kept. */
      toolCallId?: string;
      /** A picture the row renders from the attachment store. */
      image?: ToolImage;
      /** Where the picture came from, shown as a caption only. */
      sourcePath?: string;
      time?: number;
    }
  | { kind: "notice"; text: string; time?: number }
  | ({ kind: "usage"; time?: number } & UsageNumbers);

export type ChatEvent =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool"; phase: "call"; name: string; arguments: unknown; toolCallId?: string }
  | { type: "tool"; phase: "output"; name: string; text: string; toolCallId?: string }
  | {
      type: "tool";
      phase: "result";
      name: string;
      ok: boolean;
      preview: string;
      toolCallId?: string;
      image?: ToolImage;
      sourcePath?: string;
    }
  | ({ type: "usage" } & UsageNumbers)
  | { type: "done"; status: string; text: string }
  | { type: "error"; error: string };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function readJson<T>(response: Response): Promise<T> {
  const body = (await response.json().catch(() => undefined)) as (T & { error?: string }) | undefined;
  if (!response.ok) {
    throw new ApiError(response.status, typeof body?.error === "string" ? body.error : `HTTP ${response.status}`);
  }
  if (body === undefined) throw new Error(`HTTP ${response.status}`);
  return body;
}

async function requestJson<T>(method: string, url: string, body?: unknown): Promise<T> {
  return readJson<T>(
    await fetch(url, {
      method,
      headers: {
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" })
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })
  );
}

export async function getJson<T>(url: string): Promise<T> {
  return requestJson<T>("GET", url);
}

export async function postJson<T>(url: string, body?: unknown): Promise<T> {
  return requestJson<T>("POST", url, body ?? {});
}

export async function putJson<T>(url: string, body?: unknown): Promise<T> {
  return requestJson<T>("PUT", url, body ?? {});
}

export async function saveModel(profile: ModelProfile): Promise<{ profile: ModelProfile }> {
  return putJson<{ profile: ModelProfile }>("/api/model", { profile });
}

/** Drop the cell pin so this cell follows the machine default again. */
export async function followDefault(): Promise<{ profile: ModelProfile; modelSource: string }> {
  return requestJson<{ profile: ModelProfile; modelSource: string }>("DELETE", "/api/model");
}

/** Write the machine default; affects cells that do not pin a profile. */
export async function saveDefaults(defaults: Defaults): Promise<{ defaults: Defaults }> {
  return putJson<{ defaults: Defaults }>("/api/defaults", defaults);
}

export async function getCatalog(): Promise<Catalog> {
  return getJson<Catalog>("/api/catalog");
}

/** Pin the port `agent.json` starts on; it takes effect on the next restart. */
/** Replace this session's frozen prompt; takes effect on the next turn. */
export async function reloadSystem(): Promise<{ changed: boolean; hash: string; frozenAt?: number }> {
  return postJson<{ changed: boolean; hash: string; frozenAt?: number }>("/api/system/reload");
}

export async function savePort(port: number): Promise<{ port: number }> {
  return putJson<{ port: number }>("/api/port", { port });
}

export async function testModel(profile: ModelProfile): Promise<ModelTestResult> {
  return postJson<ModelTestResult>("/api/model/test", { profile });
}

/** Admit one picture into the cell's store; the reply is its durable reference. */
export async function attachImage(data: Blob, name?: string): Promise<ToolImage> {
  const query = name === undefined || name === "" ? "" : `?name=${encodeURIComponent(name)}`;
  const body = await readJson<{ image: ToolImage }>(
    await fetch(`/api/attach${query}`, { method: "POST", body: data })
  );
  return body.image;
}

export async function getJobs(): Promise<JobsSnapshot> {
  return getJson<JobsSnapshot>("/api/jobs");
}

/** A suffix of one job's log. Without `offset`, the tail (last 64KB). */
export async function getJobOutput(id: string, offset?: number): Promise<JobOutput> {
  const query = new URLSearchParams({ id });
  if (offset !== undefined) query.set("offset", String(offset));
  return getJson<JobOutput>(`/api/jobs/output?${query.toString()}`);
}

export async function stopJob(id: string): Promise<{ id: string; stopped: boolean; status: JobStatus }> {
  return postJson<{ id: string; stopped: boolean; status: JobStatus }>("/api/jobs/stop", { id });
}

export async function clearJobs(): Promise<{ cleared: number }> {
  return postJson<{ cleared: number }>("/api/jobs/clear");
}

/** Stream one turn; `onEvent` sees each SSE frame before the request ends. */
export async function streamChat(
  text: string,
  onEvent: (event: ChatEvent) => void,
  signal: AbortSignal,
  images?: ToolImage[]
): Promise<void> {
  const response = await fetch("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, ...(images === undefined || images.length === 0 ? {} : { images: images.map((image) => ("id" in image ? image.id : image.path)) }) }),
    signal
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({ error: `HTTP ${response.status}` }))) as { error?: string };
    throw new ApiError(response.status, body.error ?? `HTTP ${response.status}`);
  }
  if (response.body === null) throw new Error("no stream");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary >= 0) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      for (const line of frame.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        try {
          onEvent(JSON.parse(line.slice("data: ".length)) as ChatEvent);
        } catch {
          // a frame we cannot read is not worth killing the turn for
        }
      }
      boundary = buffer.indexOf("\n\n");
    }
  }
}
