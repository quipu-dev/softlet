/**
 * A turn's life in the record stream.
 *
 * `turn/start` opens it, `turn/resume` counts a continuation, `turn/interrupt`
 * says why it stopped early (when something had the chance to write), and
 * `turn/end` closes it. A turn without `turn/end` was cut off by the process
 * going away; a turn ending with `status: "interrupted"` can still be resumed.
 */
import type { SessionRecord } from "@softlet/session";

/**
 * How many times one turn may be continued after an unexpected interruption
 * (a crash, or a restart nobody marked as "keep going").
 * This is a per-turn crash-loop bound, not a concurrency policy: every open
 * turn is restored; a turn that already crashed the process twice is closed
 * with a notice and left for the reader to resume by hand.
 */
export const MAX_AUTO_RESUME = 2;

/**
 * How many times one turn may be continued because a caller explicitly asked
 * the restart to keep it going. Kept separate from {@link MAX_AUTO_RESUME} so
 * an intentional restart does not spend the crash budget, while a boot loop
 * still cannot run forever.
 */
export const MAX_FORCE_RESUME = 8;

/**
 * Why a turn is being continued. `manual` is the reader pressing "continue";
 * `reload` is a hot replacement handing the turn to the new generation.
 */
export type ResumeMode = "auto" | "force" | "manual" | "reload";

/** What the log says interrupted the turn, when that is known. */
export type ResumeReason = "restart" | "crash" | "reload" | "user" | "limit" | "unknown";

export type TurnEnd = { status: string; reason?: string };

export type TurnState = {
  turnId: string;
  /** The prompt this turn answers; a resume replays it. */
  text: string;
  startedAt: number;
  /** Every continuation so far, whatever its mode. */
  attempts: number;
  /** Automatic continuations after an unexpected interruption. */
  autoResumes: number;
  /** Continuations explicitly requested by a restart. */
  forceResumes: number;
  /** Continuations the reader asked for. */
  manualResumes: number;
  /** Handoffs caused by a hot replacement. */
  reloadResumes: number;
  /** Undefined while the turn is still open. */
  end?: TurnEnd;
  /** Why it was interrupted, when an interrupt record exists. */
  interrupted?: string;
};

/** The mode a stored `turn/resume` record names; old records mean `auto`. */
function resumeModeOf(value: unknown): ResumeMode {
  return value === "force" || value === "manual" || value === "reload" ? value : "auto";
}

function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The most recent turn in the log, open or closed. */
export function lastTurn(records: readonly SessionRecord[]): TurnState | undefined {
  let turn: TurnState | undefined;
  for (const record of records) {
    switch (record.type) {
      case "turn/start": {
        const turnId = string(record.data.turnId);
        if (turnId === "") break;
        turn = {
          turnId,
          text: string(record.data.text),
          startedAt: record.time,
          attempts: 0,
          autoResumes: 0,
          forceResumes: 0,
          manualResumes: 0,
          reloadResumes: 0
        };
        break;
      }
      case "turn/resume": {
        if (turn === undefined || string(record.data.turnId) !== turn.turnId) break;
        turn.attempts += 1;
        const mode = resumeModeOf(record.data.mode);
        if (mode === "force") turn.forceResumes += 1;
        else if (mode === "manual") turn.manualResumes += 1;
        else if (mode === "reload") turn.reloadResumes += 1;
        else turn.autoResumes += 1;
        // A continuation reopens the turn. Without this, a second crash in a
        // resumed run still looked like the old closed turn: recovery skipped
        // dangling calls and a manual resume whose old reason was "user" was
        // silently abandoned.
        turn.end = undefined;
        break;
      }
      case "turn/interrupt": {
        if (turn !== undefined && string(record.data.turnId) === turn.turnId) {
          turn.interrupted = string(record.data.reason) || "unknown";
        }
        break;
      }
      case "turn/end": {
        if (turn !== undefined && string(record.data.turnId) === turn.turnId) {
          const status = string(record.data.status) || "done";
          const reason = string(record.data.reason);
          turn.end = { status, ...(reason === "" ? {} : { reason }) };
        }
        break;
      }
      default:
        break;
    }
  }
  return turn;
}

/** What a call that never got a result says in the transcript. */
export const INTERRUPTED_RESULT = "（这次工具调用没有结果：回合在执行中被中断。它可能已经生效，也可能没有。）";

/**
 * Tool calls the last turn dispatched and never finished: records written
 * between its opening and now, minus the ones a result closed.
 */
export function danglingCalls(records: readonly SessionRecord[]): Array<{ toolCallId?: string; name: string }> {
  let start = -1;
  for (const [index, record] of records.entries()) {
    if (record.type === "turn/start") start = index;
  }
  if (start === -1) return [];
  const open: Array<{ toolCallId?: string; name: string }> = [];
  for (const record of records.slice(start)) {
    if (record.type === "tool/call") {
      const toolCallId = string(record.data.toolCallId);
      open.push({ name: string(record.data.name) || "tool", ...(toolCallId === "" ? {} : { toolCallId }) });
      continue;
    }
    if (record.type !== "tool/result") continue;
    const toolCallId = string(record.data.toolCallId);
    const at = toolCallId === ""
      ? 0
      : open.findIndex((call) => call.toolCallId === toolCallId);
    if (at !== -1 && open.length > 0) open.splice(at, 1);
  }
  return open;
}

/** A turn the process left behind: started, never closed. */
export function isOpen(turn: TurnState | undefined): boolean {
  return turn !== undefined && turn.end === undefined;
}

/** A turn worth continuing: open, or closed as interrupted (stop, crash, restart). */
export function isResumable(turn: TurnState | undefined): boolean {
  if (turn === undefined) return false;
  return turn.end === undefined || turn.end.status === "interrupted";
}

/** How many continuations of this mode the turn has already had. */
export function resumeCount(turn: TurnState, mode: ResumeMode): number {
  if (mode === "force") return turn.forceResumes;
  if (mode === "manual") return turn.manualResumes;
  if (mode === "reload") return turn.reloadResumes;
  return turn.autoResumes;
}

/** The per-turn ceiling for a mode, or undefined when the mode is unbounded. */
export function resumeLimit(mode: ResumeMode): number | undefined {
  if (mode === "force") return MAX_FORCE_RESUME;
  if (mode === "manual") return undefined;
  if (mode === "reload") return undefined;
  return MAX_AUTO_RESUME;
}

/**
 * Whether another continuation is allowed. Manual continuations are the
 * reader's explicit choice and are never capped.
 */
export function canResume(
  turn: TurnState | undefined,
  mode: ResumeMode
): { ok: true; limit?: number } | { ok: false; limit: number } {
  const limit = resumeLimit(mode);
  if (turn === undefined) return { ok: false, limit: limit ?? 0 };
  if (limit === undefined) return { ok: true };
  return resumeCount(turn, mode) < limit ? { ok: true, limit } : { ok: false, limit };
}
