/**
 * Which sessions the list shows for what the reader typed.
 *
 * Two things identify a session: the title it named itself with, and the id it
 * is stored under. Both are searched, case-insensitively; an empty query keeps
 * everything, so the list never depends on the field having focus.
 */
import type { SessionSummary } from "./types.js";

/**
 * One line about the sessions this build cannot read. It states what happened
 * and what did not; it does not offer to convert anything, because conversion
 * is not something the host can promise.
 */
export function unreadableNotice(sessions: readonly SessionSummary[]): string | undefined {
  const count = sessions.filter(
    (session) => session.state === "unreadable-format" || session.state === "unreadable-header"
  ).length;
  if (count === 0) return undefined;
  return `${count} 个会话的文件本版本读不了：未打开，也未修改。`;
}

export function filterSessions(sessions: readonly SessionSummary[], query: string): SessionSummary[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [...sessions];
  return sessions.filter(
    (session) => (session.title ?? "").toLowerCase().includes(needle) || session.id.toLowerCase().includes(needle)
  );
}
