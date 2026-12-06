import {
  AGENT_KERNEL_SCHEMA_VERSION,
  AGENT_KERNEL_SCHEMA_VERSIONS,
  type AgentState
} from "./contracts.js";
import { AgentKernelError } from "./errors.js";

/**
 * Long-lived runs must survive kernel upgrades: a run persisted under an older
 * schema version is upgraded here, step by step along
 * {@link AGENT_KERNEL_SCHEMA_VERSIONS}, before it re-enters the loop. Durable
 * stores call this from `load()` (their `migrate` option, default on); hosts
 * with custom stores can call it directly. Unknown versions still hard-fail —
 * migration is a designed path, not a guess.
 */
type Upgrader = (state: Record<string, unknown>) => Record<string, unknown>;

const UPGRADERS: Record<string, Upgrader> = {
  // 2026-05-28.1 → 2026-07-11.1: the bump added event types (user_message,
  // richer reflection payloads) — the state structure is unchanged, so the
  // upgrade is a version restamp.
  "2026-05-28.1": (state) => ({ ...state, schemaVersion: "2026-07-11.1" }),
  // 2026-07-11.1 → 2026-07-12.1: policy denials became recoverable observations
  // (an event-semantics change; replay branches on per-entry versions) — the
  // state structure is unchanged, so the upgrade is a version restamp.
  "2026-07-11.1": (state) => ({ ...state, schemaVersion: "2026-07-12.1" })
};

export function migrateAgentState(payload: unknown): AgentState {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new AgentKernelError("STATE_SCHEMA_MISMATCH", "State payload is not an object", {
      received: typeof payload
    });
  }

  let state = payload as Record<string, unknown>;
  let steps = 0;
  while (state.schemaVersion !== AGENT_KERNEL_SCHEMA_VERSION) {
    const version = String(state.schemaVersion);
    const upgrader = UPGRADERS[version];
    if (upgrader === undefined || steps >= AGENT_KERNEL_SCHEMA_VERSIONS.length) {
      throw new AgentKernelError(
        "STATE_SCHEMA_MISMATCH",
        `no migration path from schema version: ${version}`,
        { received: version, expected: AGENT_KERNEL_SCHEMA_VERSION }
      );
    }
    state = upgrader(state);
    steps += 1;
  }

  return state as unknown as AgentState;
}
