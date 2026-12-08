/**
 * Staleness, not reloading.
 *
 * A rebuild replaces the shell under an open page and a restart replaces the
 * server; either way the page is now old. It never reloads itself — the reader
 * decides when to pick up the new software — so all this module does is name
 * the reason, which decides the wording of the reminder.
 */
export type StaleReason = "apply" | "restart";

/** The part of `/health` this decision needs. */
export type HealthSample = { revision?: number; bootId?: string };

/**
 * Fold one health sample into the staleness flag.
 *
 * A different `bootId` is a new process, and outranks a revision change. The
 * revision alone is not enough: it is an in-memory counter that starts at zero
 * with every process, so "1 → 0" and "0 → 0" are both possible across a
 * restart. Comparing boot ids makes the decision independent of whether a poll
 * happened to land while the host was down.
 */
export function staleAfter(
  previous: StaleReason | undefined,
  health: HealthSample,
  known: HealthSample | undefined
): StaleReason | undefined {
  if (known === undefined) return previous;
  if (health.bootId !== undefined && known.bootId !== undefined && health.bootId !== known.bootId) {
    return "restart";
  }
  if (health.revision !== undefined && known.revision !== undefined && health.revision !== known.revision) {
    return "apply";
  }
  return previous;
}
