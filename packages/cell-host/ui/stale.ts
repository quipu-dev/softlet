/**
 * Staleness, not reloading.
 *
 * A rebuild replaces the shell under an open page and a restart may change the
 * server's routes; either way the page is now old. It never reloads itself —
 * the reader decides when to pick up the new software — so all this module
 * does is name the reason, which decides the wording of the reminder.
 */
export type StaleReason = "apply" | "restart";

/**
 * Fold one health probe into the staleness flag.
 *
 * `missed` means the previous probe could not reach the host at all, so the
 * host came back: that is a restart, and a restart outranks a rebuild. An
 * unchanged revision keeps whatever was already known stale.
 */
export function staleAfter(
  previous: StaleReason | undefined,
  health: { revision?: number },
  knownRevision: number | undefined,
  missed: boolean
): StaleReason | undefined {
  if (missed) return "restart";
  if (knownRevision !== undefined && health.revision !== knownRevision) return "apply";
  return previous;
}
