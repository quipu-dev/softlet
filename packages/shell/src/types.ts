/**
 * The view model the shell renders. It is the shell's public interface: the
 * page maps HTTP payloads onto these shapes, so the shell never imports the
 * page's transport (`api.ts`) and the two packages keep a one-way dependency.
 */

/** The document theme. The page owns the state; the shell renders the control. */
export type Theme = "dark" | "light";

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
  /** Header that carries the conversation id for routes that require one. */
  sessionHeader?: string;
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
  sessionHeader?: string;
  key: { status: "configured" | "missing"; source: "env" | "file" | "none"; name?: string };
  models: CatalogModel[];
};

export type Catalog = {
  providers: CatalogProvider[];
  default?: Defaults;
  error?: string;
};

export type Config = {
  id: string;
  name: string;
  profile: ModelProfile;
  modelSource: "cell" | "machine" | "code";
  key: KeyState;
  defaults?: Defaults;
  /** Present when the machine default or the cell pin cannot be used. */
  error?: string;
  /** Failed observations before a turn stops; `"off"` disables the stop. */
  maxFailures?: number | "off";
  /** The port pinned in `agent.json`, when one is. */
  port?: number;
  /** Port this process is listening on right now. */
  actualPort?: number;
  /** Context capacity of the active model, when this cell declares one. */
  contextWindow?: number;
  revision?: number;
};

export type SessionState = "ok" | "unreadable-format" | "unreadable-header" | "invalid-records";

export type SessionSummary = {
  id: string;
  /**
   * `ok` and `invalid-records` can be opened; the latter read-only, because its
   * log holds a record type its format does not allow.
   */
  state: SessionState;
  /** The format id from the header, when the header was readable at all. */
  format?: string;
  title?: string;
  createdAt?: number;
  /** When the log last moved; the list is ordered by this, newest first. */
  updatedAt?: number;
  records?: number;
  /** Record types outside the session format's vocabulary; present for `invalid-records`. */
  unknownTypes?: string[];
  running?: boolean;
};

export type JobStatus = "running" | "stopping" | "exited" | "stopped" | "failed";
export type JobOrigin = "job" | "shell";

/** One host-owned background process, as the page sees it. */
export type JobSummary = {
  id: string;
  command: string;
  /** A name the model gave the task; the row falls back to the command. */
  label?: string;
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

/**
 * A sentence the reader typed while a turn was running.
 *
 * It is shown as an ordinary user bubble under the transcript, but it is not
 * part of it yet: the 202 only confirms delivery. It becomes a row (and a
 * process boundary) when the host reports a request carried it.
 */
export type OutboxItem = {
  id: string;
  text: string;
  images?: ToolImage[];
  /** The session that owns this waiting sentence. */
  sessionId?: string;
  /**
   * sending: the request is in flight; waiting: delivered, no model request has
   * carried it yet; failed: refused; unconfirmed: no answer.
   */
  state: "sending" | "waiting" | "failed" | "unconfirmed";
  /** The log position a delivered sentence landed at, once the host confirmed it. */
  seq?: number;
  time?: number;
};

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
  | {
      kind: "user";
      text: string;
      /** The log position of a steering sentence; identifies it across live and history. */
      seq?: number;
      images?: ToolImage[];
      time?: number;
      /** Said while the turn was running: it stays inside that turn. */
      steered?: boolean;
      /**
       * A model request carried it. `false` means it arrived while the model was
       * already answering and no request followed; `undefined` means the log
       * predates the record that answers this, and nothing is claimed.
       */
      read?: boolean;
    }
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
  | {
      /** A block the model reads: context loaded at the start, a replacement, or an event. */
      kind: "context";
      block: string;
      label: string;
      mode: "load" | "update" | "event";
      /** A title the projection chose; otherwise the row derives one from mode. */
      title?: string;
      /** Exactly what the model was shown, tags and all. */
      text: string;
      /** What moved in this block's set of names, when it has one. */
      change?: { added: string[]; removed: string[] };
      time?: number;
    }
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
  | {
      /**
       * A durable turn-lifecycle fact. It renders nothing itself; the turn
       * projection uses it to tell "waiting to continue" from "finished".
       */
      kind: "turn";
      event: "start" | "resume" | "interrupt" | "end" | "abandon";
      status?: string;
      reason?: string;
      time?: number;
    }
  | { kind: "notice"; text: string; time?: number }
  | ({ kind: "usage"; time?: number } & UsageNumbers);
