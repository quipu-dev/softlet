/**
 * The state the stable boot layer owns and every hot generation shares.
 *
 * A generation is replaceable code; the things that outlive it are the cell's
 * live processes, open turns, sessions and the revision the page watches. They
 * live on this plain object so a new generation (loaded from a fresh artifact
 * snapshot) sees exactly what the previous one saw.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

export type ApplyResult = {
  ok: boolean;
  revision: number;
  log: string;
  /** The generation that took over, when the reload succeeded. */
  generation?: number;
  /** True when a new generation is now serving requests. */
  reloaded?: boolean;
  /** The tools the new generation offers; present when reloaded. */
  tools?: string[];
  /** Tools the reload added to the model's request schemas. */
  addedTools?: string[];
  /** Tools the reload removed from the model's request schemas. */
  removedTools?: string[];
};

export type ActiveTurn = {
  controller: AbortController;
  turnId: string;
  startedAt: number;
  /** A hot replacement asked this turn to stop so the new generation continues it. */
  handoff?: boolean;
  /** The generation that started this turn; used to hand off only older turns. */
  generation?: number;
};

export type SharedState = {
  /** Bumped after a build hot-swaps the serving generation; the page watches it. */
  revision: number;
  /** Sequence number of the generation now serving. */
  generation: number;
  /** In-memory single-writer session registry; values are SessionFile instances. */
  sessions: Map<string, unknown>;
  /** The pointer to the current session (not necessarily the page's session). */
  session: unknown;
  /** One active turn per session id (host-owned, not connection-owned). */
  turns: Map<string, ActiveTurn>;
  /** One inbox per session id, kept across turns and generations. */
  inboxes: Map<string, unknown>;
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
};

export type HotHost = {
  /** Handle one HTTP request. Must never reject: errors become responses. */
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  /** First process boot only: close turns a dead process left open and resume them. */
  recover?: () => Promise<void>;
  /** Called on process shutdown; stop jobs owned by the host. */
  shutdown?: () => Promise<void>;
};
