/**
 * Shared test helpers. The kernel no longer ships in-memory/console observers or
 * an incrementing id generator (ADR-SSF2QWMF), so tests that need to record events
 * or assert on stable ids bring their own tiny versions.
 */
import type { AgentEvent, IdGenerator, Observer } from "../index.js";

export type RecordingObserver = Observer & { readonly events: AgentEvent[] };

export function recordingObserver(): RecordingObserver {
  const events: AgentEvent[] = [];
  return {
    events,
    async emit(event: AgentEvent): Promise<void> {
      events.push(event);
    }
  };
}

/** Deterministic ids so a test can reason about order without a uuid. */
export function incrementalIds(prefix = "id"): IdGenerator {
  let next = 1;
  return {
    nextId: () => `${prefix}-${next++}`
  };
}

export const NOW = "2026-07-12T00:00:00.000Z";
