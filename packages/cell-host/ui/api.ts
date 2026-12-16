/** The optional HTTP surface a cell offers. Nothing here is a platform protocol. */

import type {
  Catalog,
  Defaults,
  JobOutput,
  JobsSnapshot,
  JobStatus,
  ModelProfile,
  ToolImage,
  UsageNumbers
} from "@softlet/shell";

/**
 * The view model belongs to the shell package; the page re-exports it so the
 * page's own code keeps one import (`./api.js`) for transport and types.
 */
export type {
  Catalog,
  CatalogModel,
  CatalogProvider,
  Config,
  Defaults,
  Item,
  JobOrigin,
  JobOutput,
  JobsSnapshot,
  JobStatus,
  JobSummary,
  KeyState,
  ModelInputModality,
  ModelProfile,
  ModelProvider,
  ReasoningEffort,
  ReasoningMode,
  SessionState,
  SessionSummary,
  Theme,
  ThinkingLevel,
  ToolImage,
  UsageNumbers
} from "@softlet/shell";

export type Health = {
  ok: boolean;
  id: string;
  cell: string;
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

/** What `/api/ui` publishes so a page can update itself in place. */
export type UiAssets = {
  revision: number;
  generation?: number;
  /** Content-hashed entry chunk of the generation's shell. */
  entry?: string;
  css?: string[];
  /** Shared dependency chunk; a different URL means a normal refresh is needed. */
  vendor?: string;
};

export type ChatEvent =
  | { type: "text"; text: string }
  /** A block that changed or happened while the turn was running. */
  | {
      type: "context";
      block: string;
      label: string;
      /** `load` is a session installing its blocks; `update`/`event` happen mid-turn. */
      mode: "load" | "update" | "event";
      /** A title the host chose; otherwise the row derives one from the mode. */
      title?: string;
      text: string;
      change?: { added: string[]; removed: string[] };
    }
  | { type: "thinking"; text: string }
  /** A steering sentence a request just carried; placed at the request boundary. */
  | { type: "steer"; seq: number; text: string; time?: number; images?: ToolImage[] }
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

export async function getUi(): Promise<UiAssets> {
  return getJson<UiAssets>("/api/ui");
}

export async function getCatalog(): Promise<Catalog> {
  return getJson<Catalog>("/api/catalog");
}

/** Pin the port this cell listens on; the host rebinds the listener immediately. */
export async function savePort(port: number): Promise<{ port: number; actualPort?: number }> {
  return putJson<{ port: number; actualPort?: number }>("/api/port", { port });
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
/**
 * Admit a message for the running turn. The host answers with an acceptance,
 * not a stream: the turn keeps its socket and the sentence rides the next
 * model request.
 */
export async function steerChat(
  text: string,
  images?: ToolImage[],
  session?: string
): Promise<{ turnId: string; seq: number }> {
  const response = await fetch("/api/steer", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text,
      ...(session === undefined || session === "" ? {} : { session }),
      ...(images === undefined || images.length === 0
        ? {}
        : { images: images.map((image) => ("id" in image ? image.id : image.path)) })
    })
  });
  const body = (await response.json().catch(() => ({ error: `HTTP ${response.status}` }))) as {
    turnId?: string;
    seq?: number;
    error?: string;
  };
  if (!response.ok) throw new ApiError(response.status, body.error ?? `HTTP ${response.status}`);
  return { turnId: body.turnId ?? "", seq: body.seq ?? 0 };
}

export async function streamChat(
  text: string,
  onEvent: (event: ChatEvent) => void,
  signal: AbortSignal,
  images?: ToolImage[],
  session?: string
): Promise<void> {
  const response = await fetch("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text,
      ...(session === undefined || session === "" ? {} : { session }),
      ...(images === undefined || images.length === 0 ? {} : { images: images.map((image) => ("id" in image ? image.id : image.path)) })
    }),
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
