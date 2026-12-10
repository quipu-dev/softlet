/**
 * One line about the sessions this build cannot read. It states what happened
 * and what did not; it does not offer to convert anything, because conversion
 * is not something the host can promise.
 */
import type { SessionSummary } from "./api.js";

export function unreadableNotice(sessions: readonly SessionSummary[]): string | undefined {
  const count = sessions.filter((session) => session.state !== "ok").length;
  if (count === 0) return undefined;
  return `${count} 个会话的文件本版本读不了：未打开，也未修改。`;
}
