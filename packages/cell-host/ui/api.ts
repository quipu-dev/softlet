/** The optional HTTP surface a cell offers. Nothing here is a platform protocol. */

import type {
  Catalog,
  Defaults,
  Item,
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
/**
 * One request's worth of transcript, as the host projects it: `head` is the
 * prompt snapshot (always whole), `prefix` counts the body items the caller
 * already holds, `items` is the body from there on, and `cursor` is the last
 * record the answer covers.
 */
export type HistoryDelta = {
  head: Item[];
  prefix: number;
  items: Item[];
  cursor: number;
};

export type HistoryResponse = HistoryDelta & { cell?: string; session?: string };

/** A frame of the session stream: the sync snapshot, then chat events. */
export type FollowFrame =
  | ({ type: "sync"; cell?: string; session?: string; running: boolean } & HistoryDelta)
  | ChatEvent;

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

/**
 * Ceilings for the requests that hold a piece of UI state open: a turn stream
 * keeps the clock and the composer busy, a steer keeps its outbox entry
 * `sending`, an upload keeps the composer `attaching`, a health poll keeps the
 * connection lamp green. A dead TCP socket never settles on its own, so
 * without a ceiling that state stays open until the page is reloaded.
 */
export const STREAM_IDLE_MS = 45_000;
export const STEER_TIMEOUT_MS = 10_000;
export const ATTACH_TIMEOUT_MS = 30_000;
export const HEALTH_TIMEOUT_MS = 5_000;

/**
 * One abort controller for an optional caller signal plus our own deadline or
 * idle timer. The caller's abort is forwarded, so a deliberate stop still
 * looks like one; ours only ends this request.
 */
function linkedController(signal?: AbortSignal): {
  controller: AbortController;
  dispose: () => void;
} {
  const controller = new AbortController();
  const forward = (): void => controller.abort(signal?.reason);
  if (signal?.aborted === true) forward();
  else signal?.addEventListener("abort", forward, { once: true });
  return {
    controller,
    dispose: () => signal?.removeEventListener("abort", forward)
  };
}

/**
 * Abort the controller after `ms` without a `touch()`. The stream calls
 * `touch()` for every chunk it receives, so the ceiling measures silence, not
 * the length of a slow answer.
 */
function silenceWatch(controller: AbortController, ms: number): {
  touch: () => void;
  stop: () => void;
  fired: boolean;
} {
  const watch = {
    fired: false,
    touch: () => {
      clearTimeout(timer);
      arm();
    },
    stop: () => clearTimeout(timer)
  };
  const arm = (): void => {
    timer = setTimeout(() => {
      watch.fired = true;
      controller.abort();
    }, ms);
  };
  let timer: ReturnType<typeof setTimeout>;
  arm();
  return watch;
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

/** The transcript, from `after` on; without a cursor the whole body comes back. */
export async function getHistory(session: string, after?: number): Promise<HistoryResponse> {
  const query = after === undefined ? "" : `&after=${after}`;
  return getJson<HistoryResponse>(`/api/history?session=${encodeURIComponent(session)}${query}`);
}

/**
 * Follow a session's turn: one `sync` frame with the transcript delta, then the
 * same frames a chat stream carries. Resolves with whether a turn was running
 * when the stream closed; a caller that still has one to follow attaches again.
 */
export async function followSession(
  session: string,
  after: number | undefined,
  onFrame: (frame: FollowFrame) => void,
  signal: AbortSignal,
  idleMs = STREAM_IDLE_MS
): Promise<{ running: boolean }> {
  const { controller, dispose } = linkedController(signal);
  const watch = silenceWatch(controller, idleMs);
  let running = false;
  try {
    const query = after === undefined ? "" : `&after=${after}`;
    let response: Response;
    try {
      response = await fetch(`/api/session/stream?session=${encodeURIComponent(session)}${query}`, {
        headers: { accept: "text/event-stream" },
        cache: "no-store",
        signal: controller.signal
      });
    } catch (failure) {
      if (watch.fired && !signal.aborted) throw new Error(`连接空闲超过 ${Math.round(idleMs / 1000)} 秒`);
      throw failure;
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => ({ error: `HTTP ${response.status}` }))) as { error?: string };
      throw new ApiError(response.status, body.error ?? `HTTP ${response.status}`);
    }
    if (response.body === null) throw new Error("no stream");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch (failure) {
          if (watch.fired && !signal.aborted) throw new Error(`连接空闲超过 ${Math.round(idleMs / 1000)} 秒`);
          throw failure;
        }
        if (chunk.done) break;
        // A data frame or the host's keepalive comment proves the socket is
        // alive, so the ceiling measures silence, not thinking time.
        watch.touch();
        buffer += decoder.decode(chunk.value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          for (const line of frame.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            try {
              const parsed = JSON.parse(line.slice("data: ".length)) as FollowFrame;
              if (parsed.type === "sync") running = parsed.running;
              onFrame(parsed);
            } catch {
              // a frame we cannot read is not worth killing the stream for
            }
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // the stream is already gone; nothing to release
      }
    }
    return { running };
  } finally {
    watch.stop();
    dispose();
  }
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

/** Set the failure cap, or `"off"` to disable max_failures_reached. */
export async function saveMaxFailures(
  maxFailures: number | "off"
): Promise<{ maxFailures: number | "off" }> {
  return putJson<{ maxFailures: number | "off" }>("/api/max-failures", { maxFailures });
}

/** Admit one picture into the cell's store; the reply is its durable reference. */
export async function attachImage(
  data: Blob,
  name?: string,
  timeoutMs = ATTACH_TIMEOUT_MS
): Promise<ToolImage> {
  const query = name === undefined || name === "" ? "" : `?name=${encodeURIComponent(name)}`;
  const { controller, dispose } = linkedController();
  const watch = silenceWatch(controller, timeoutMs);
  try {
    const body = await readJson<{ image: ToolImage }>(
      await fetch(`/api/attach${query}`, { method: "POST", body: data, signal: controller.signal })
    );
    return body.image;
  } finally {
    watch.stop();
    dispose();
  }
}

/** One `/health` sample; gives up instead of letting the lamp stay green on a dead socket. */
export async function getHealth(timeoutMs = HEALTH_TIMEOUT_MS): Promise<Health> {
  const { controller, dispose } = linkedController();
  const watch = silenceWatch(controller, timeoutMs);
  try {
    return await readJson<Health>(await fetch("/health", { cache: "no-store", signal: controller.signal }));
  } finally {
    watch.stop();
    dispose();
  }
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
  session?: string,
  timeoutMs = STEER_TIMEOUT_MS
): Promise<{ turnId: string; seq: number }> {
  const { controller, dispose } = linkedController();
  const watch = silenceWatch(controller, timeoutMs);
  try {
    const response = await fetch("/api/steer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text,
        ...(session === undefined || session === "" ? {} : { session }),
        ...(images === undefined || images.length === 0
          ? {}
          : { images: images.map((image) => ("id" in image ? image.id : image.path)) })
      }),
      signal: controller.signal
    });
    const body = (await response.json().catch(() => ({ error: `HTTP ${response.status}` }))) as {
      turnId?: string;
      seq?: number;
      error?: string;
    };
    if (!response.ok) throw new ApiError(response.status, body.error ?? `HTTP ${response.status}`);
    return { turnId: body.turnId ?? "", seq: body.seq ?? 0 };
  } finally {
    watch.stop();
    dispose();
  }
}

export async function streamChat(
  text: string,
  onEvent: (event: ChatEvent) => void,
  signal: AbortSignal,
  images?: ToolImage[],
  session?: string,
  idleMs = STREAM_IDLE_MS
): Promise<void> {
  const { controller, dispose } = linkedController(signal);
  const watch = silenceWatch(controller, idleMs);
  try {
    let response: Response;
    try {
      response = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text,
          ...(session === undefined || session === "" ? {} : { session }),
          ...(images === undefined || images.length === 0 ? {} : { images: images.map((image) => ("id" in image ? image.id : image.path)) })
        }),
        signal: controller.signal
      });
    } catch (failure) {
      if (watch.fired && !signal.aborted) throw new Error(`连接空闲超过 ${Math.round(idleMs / 1000)} 秒`);
      throw failure;
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => ({ error: `HTTP ${response.status}` }))) as { error?: string };
      throw new ApiError(response.status, body.error ?? `HTTP ${response.status}`);
    }
    if (response.body === null) throw new Error("no stream");

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch (failure) {
          if (watch.fired && !signal.aborted) throw new Error(`连接空闲超过 ${Math.round(idleMs / 1000)} 秒`);
          throw failure;
        }
        if (chunk.done) break;
        // Any bytes — a data frame or the host's keepalive comment — prove the
        // socket is alive, so the ceiling measures silence, not thinking time.
        watch.touch();
        buffer += decoder.decode(chunk.value, { stream: true });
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
    } finally {
      try {
        await reader.cancel();
      } catch {
        // the stream is already gone; nothing to release
      }
    }
  } finally {
    watch.stop();
    dispose();
  }
}
