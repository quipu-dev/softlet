/**
 * A session names itself after the first thing the user asked for. The title is
 * a display label, not conversation content: it never goes to the model.
 */
import { appendRecord, type LiveSession } from "@softlet/session";

const DEFAULT_LIMIT = 20;

/** Collapse whitespace and take the leading code points, so emoji stay whole. */
export function sessionTitle(text: string, limit = DEFAULT_LIMIT): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed === "") return "";
  const points = Array.from(collapsed);
  if (points.length <= limit) return collapsed;
  return `${points.slice(0, limit).join("")}…`;
}

/** Write the title once; later turns and explicit titles win. */
export function ensureSessionTitle(session: LiveSession, text: string): string | undefined {
  if (session.title() !== undefined) return undefined;
  const title = sessionTitle(text);
  if (title === "") return undefined;
  appendRecord(session, "session/title", { title });
  return title;
}
