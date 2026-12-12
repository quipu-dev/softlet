/**
 * The restart marker: the only fact that crosses a process exit.
 *
 * `POST /api/restart` writes it before leaving with 75; the next boot consumes
 * it. Its existence is what tells a requested restart from a crash, and its
 * contents say whether the turns it interrupted must continue even after the
 * automatic crash budget is spent.
 *
 * The intent is deliberately transient. "Must continue" applies to the turns
 * named here, for the boot that follows this restart; it is not sticky. A turn
 * that needs another forced continuation must ask for another forced restart.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** How long a marker still means "this restart": older markers are crashes. */
export const RESTART_INTENT_TTL_MS = 10 * 60 * 1000;

export type RestartResume = "auto" | "force";

export type RestartTurnRef = { session: string; turnId: string };

export type RestartIntent = {
  /** ISO 8601, when the restart was asked for; also the freshness guard. */
  requestedAt: string;
  resume: RestartResume;
  /** The turns that were active when the restart was asked for. */
  turns: RestartTurnRef[];
};

/** `.softlet/restart`: a transient intent, never a tracked file. */
export function restartMarkerPath(cellRoot: string): string {
  return join(cellRoot, ".softlet", "restart");
}

function turnRefs(value: unknown): RestartTurnRef[] {
  if (!Array.isArray(value)) return [];
  const refs = new Map<string, RestartTurnRef>();
  for (const entry of value) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const session = typeof record.session === "string" ? record.session.trim() : "";
    const turnId = typeof record.turnId === "string" ? record.turnId.trim() : "";
    if (session === "" || turnId === "") continue;
    refs.set(`${session}\u0000${turnId}`, { session, turnId });
  }
  return [...refs.values()];
}

/**
 * Parse a marker. Anything unreadable, old, or without a trustworthy timestamp
 * still means a requested restart; only the `force` part is dropped.
 */
export function parseRestartIntent(text: string, now = Date.now()): RestartIntent {
  const fallback: RestartIntent = {
    requestedAt: new Date(now).toISOString(),
    resume: "auto",
    turns: []
  };
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return fallback;
    const record = parsed as Record<string, unknown>;
    const requestedAt = typeof record.requestedAt === "string" ? record.requestedAt : "";
    const at = Date.parse(requestedAt);
    // A timestamp far in the future is as untrustworthy as an old one.
    const fresh =
      Number.isFinite(at) && at <= now + 60_000 && now - at <= RESTART_INTENT_TTL_MS;
    return {
      requestedAt: Number.isFinite(at) ? new Date(at).toISOString() : new Date(now).toISOString(),
      resume: record.resume === "force" && fresh ? "force" : "auto",
      turns: record.resume === "force" && fresh ? turnRefs(record.turns) : []
    };
  } catch {
    // A legacy marker was a bare ISO timestamp; it is still a requested restart.
    return fallback;
  }
}

/** The intent behind an existing marker, or undefined when there is none. */
export function readRestartIntent(cellRoot: string, now = Date.now()): RestartIntent | undefined {
  const path = restartMarkerPath(cellRoot);
  if (!existsSync(path)) return undefined;
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    text = "";
  }
  return parseRestartIntent(text, now);
}

/** Write the marker atomically: a torn file would still read as a restart. */
export function writeRestartIntent(cellRoot: string, intent: RestartIntent): void {
  const path = restartMarkerPath(cellRoot);
  mkdirSync(join(cellRoot, ".softlet"), { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(intent)}\n`);
  renameSync(temporary, path);
}

export function removeRestartIntent(cellRoot: string): void {
  rmSync(restartMarkerPath(cellRoot), { force: true });
}

/** Whether this intent names a particular turn. */
export function namesTurn(intent: RestartIntent, session: string, turnId: string): boolean {
  return intent.turns.some((turn) => turn.session === session && turn.turnId === turnId);
}

/**
 * The continuation mode the next boot gives a turn. Forced continuation is
 * scoped: a turn the restart did not name is an ordinary interruption.
 */
export function resumeModeFor(
  intent: RestartIntent | undefined,
  session: string,
  turnId: string
): "auto" | "force" {
  return intent?.resume === "force" && namesTurn(intent, session, turnId) ? "force" : "auto";
}
