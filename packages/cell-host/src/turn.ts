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
 * How many times one turn may be continued automatically before it stops.
 * This is a per-turn crash-loop bound, not a concurrency policy: every open
 * turn is restored; a turn that already crashed the process twice is closed
 * with a notice and left for the reader to resume by hand.
 */
export const MAX_AUTO_RESUME = 2;

export type TurnEnd = { status: string; reason?: string };

export type TurnState = {
  turnId: string;
  /** The prompt this turn answers; a resume replays it. */
  text: string;
  startedAt: number;
  /** Continuations so far, so a crash loop cannot run forever. */
  attempts: number;
  /** Undefined while the turn is still open. */
  end?: TurnEnd;
  /** Why it was interrupted, when an interrupt record exists. */
  interrupted?: string;
};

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
        turn = { turnId, text: string(record.data.text), startedAt: record.time, attempts: 0 };
        break;
      }
      case "turn/resume": {
        if (turn !== undefined && string(record.data.turnId) === turn.turnId) turn.attempts += 1;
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

/** A turn the process left behind: started, never closed. */
export function isOpen(turn: TurnState | undefined): boolean {
  return turn !== undefined && turn.end === undefined;
}

/** A turn worth continuing: open, or closed as interrupted by a stop. */
export function isResumable(turn: TurnState | undefined): boolean {
  if (turn === undefined) return false;
  return turn.end === undefined || turn.end.status === "interrupted";
}
