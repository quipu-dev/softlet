/**
 * The state the stable boot layer owns and every hot generation shares.
 *
 * A generation is replaceable code; the things that outlive it are the cell's
 * live processes, open turns, sessions and the revision the page watches. They
 * live on this plain object so a new generation (loaded from a fresh artifact
 * snapshot) sees exactly what the previous one saw.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { LiveSession } from "@softlet/session";

/**
 * Version of the shared-state shape a generation expects to find. A host that
 * sees a different value refuses to load, so an incompatible change to the
 * objects that outlive a generation fails at the swap instead of at the first
 * request — and the serving generation keeps serving until the process is
 * restarted with new code on both sides.
 */
export const GENERATION_PROTOCOL = 1;

/** After this many generations loaded by one process, a restart is worth suggesting. */
export const RESTART_SUGGESTED_AFTER = 8;

/** A restart is the only way to unload module graphs; this is the advisory threshold. */
export function restartSuggested(generation: number): boolean {
  return generation > RESTART_SUGGESTED_AFTER;
}

export type ApplyResult = {
  ok: boolean;
  revision: number;
  log: string;
  /** The generation that took over (or the one still serving when nothing changed). */
  generation?: number;
  /** True when a new generation is now serving requests. */
  reloaded?: boolean;
  /** True when the build produced no artifact change; nothing was swapped. */
  unchanged?: boolean;
  /** True when the built boot layer differs from the one this process started with. */
  bootChanged?: boolean;
  /** The tools the new generation offers; present when reloaded or unchanged. */
  tools?: string[];
  /** Tools the reload added to the model's request schemas. */
  addedTools?: string[];
  /** Tools the reload removed from the model's request schemas. */
  removedTools?: string[];
  /** How many generation records the boot layer still holds (including retained ones kept for debugging). */
  generations?: number;
  /** The turn this apply handed to the new generation; its old runner stops at the step boundary. */
  handoff?: { session: string; turnId: string };
};

/** A turn one generation asked the next one to continue after an apply. */
export type PendingHandoff = {
  session: string;
  turnId: string;
  /** The generation that was serving when the handoff was requested. */
  from: number;
  /** When it was requested; the wait for the old turn to leave is bounded. */
  at: number;
};

export type GenerationStatus = "serving" | "retiring" | "retired";

/** One generation as the boot layer reports it: code identity plus what still holds it. */
export type GenerationInfo = {
  sequence: number;
  status: GenerationStatus;
  /** Snapshot directory, relative to the cell root. */
  snapshot: string;
  /** Content digest of the artifacts this generation runs; equal digests mean the same build. */
  digest: string;
  /** Tool names the generation declared when it was created. */
  tools: string[];
  createdAt: string;
  retiredAt?: string;
  /** How long loading this generation (stage + import + createHost + verify) took, when measured. */
  loadMs?: number;
  /** How long the build that produced this generation took, when it came from an apply. */
  buildMs?: number;
  /** HTTP requests currently being handled by this generation. */
  requests: number;
  /** Turns that started in this generation and have not finished. */
  turns: number;
};

export type ActiveTurn = {
  controller: AbortController;
  turnId: string;
  startedAt: number;
  /** A hot replacement asked this turn to stop so the new generation continues it. */
  handoff?: boolean;
  /** A user restart asked this turn to stop; the next process does not continue it. */
  restart?: boolean;
  /** The generation that started this turn; used to hand off only older turns. */
  generation?: number;
};

/**
 * One page following a session's live events. The generation that opened the
 * stream owns the closure; a turn handed to a newer generation still reaches it
 * through this shared set, so a handoff never drops a reader.
 */
export type SessionFollower = {
  send: (event: Record<string, unknown>) => void;
  close: () => void;
};

export type SharedState = {
  /** The protocol this shared state speaks; see {@link GENERATION_PROTOCOL}. */
  protocol?: number;
  /** Bumped after a build hot-swaps the serving generation; the page watches it. */
  revision: number;
  /** Sequence number of the generation now serving. */
  generation: number;
  /**
   * In-memory single-writer session registry. Values are the objects an earlier
   * generation created and this one inherited: only the `LiveSession` members
   * are guaranteed (docs/hot-reload.md).
   */
  sessions: Map<string, LiveSession>;
  /** The pointer to the current session (not necessarily the page's session). */
  session: LiveSession | undefined;
  /** One active turn per session id (host-owned, not connection-owned). */
  turns: Map<string, ActiveTurn>;
  /** One inbox per session id, kept across turns and generations. */
  inboxes: Map<string, unknown>;
  /** Pages attached to each session's live events (see {@link SessionFollower}). */
  followers?: Map<string, Set<SessionFollower>>;
  /** Host-level jobs; created once by the first generation and kept. */
  jobs?: unknown;
  /** Durable attachment store; created once and kept. */
  attachments?: unknown;
  /** Route job settlement to whichever generation is currently serving. */
  jobSettled?: (job: unknown) => void;
  /** Continue turns an apply handed off to the generation that just took over. */
  adoptTurns?: (turns: Array<{ session: string; turnId: string }>) => Promise<void>;
  /** Tool names declared by the generation now serving; read by apply results. */
  toolNames?: string[];
  /** Turns an apply handed to a newer generation that have not been adopted yet. */
  pendingHandoffs?: PendingHandoff[];
  /** Wakes the serving generation's handoff watcher, when it registered one. */
  wakeHandoffs?: () => void;
};

export type BootApi = {
  /** Rebuild artifacts and hot-swap the serving generation. Serialized. */
  apply: () => Promise<ApplyResult>;
  /** Move the listening socket to another port without restarting the process. */
  rebindPort: (port: number) => Promise<number>;
  /** The port currently listening. */
  actualPort: () => number;
  /** Identifies this process; pages compare it across polls. */
  readonly bootId: string;
  /** Every generation this process knows, serving or not. Older boot layers lack it. */
  generations?: () => GenerationInfo[];
  /** Tell the boot layer a turn may have finished, so retiring generations can be released. */
  markIdle?: () => void;
  /** True when the boot layer itself serves `/api/events` (so generations do not hold streams). */
  readonly events?: boolean;
};

export type HotHost = {
  /** Handle one HTTP request. Must never reject: errors become responses. */
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  /** Pre-flight self-check run before the generation is swapped in; a throw rejects it. */
  verify?: () => void | Promise<void>;
  /** First process boot only: close turns a dead process left open and resume them. */
  recover?: () => Promise<void>;
  /**
   * A user restart is leaving: abort every active turn and close its log as
   * interrupted with reason `restart` (no automatic continuation). Returns how
   * many turns were stopped.
   */
  prepareRestart?: () => Promise<number>;
  /** Called on process shutdown; stop jobs owned by the host. */
  shutdown?: () => Promise<void>;
};
