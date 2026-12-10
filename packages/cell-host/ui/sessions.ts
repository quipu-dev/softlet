/**
 * Which sessions the list shows for what the reader typed.
 *
 * Two things identify a session: the title it named itself with, and the id it
 * is stored under. Both are searched, case-insensitively; an empty query keeps
 * everything, so the list never depends on the field having focus.
 */
import type { SessionSummary } from "./api.js";

export function filterSessions(sessions: readonly SessionSummary[], query: string): SessionSummary[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [...sessions];
  return sessions.filter(
    (session) => (session.title ?? "").toLowerCase().includes(needle) || session.id.toLowerCase().includes(needle)
  );
}
