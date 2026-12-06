import { describe, expect, it } from "vitest";
import { AGENT_KERNEL_SCHEMA_VERSION, migrateAgentState, type AgentState } from "../index.js";

const NOW = "2026-05-28T00:00:00.000Z";

function legacyState(): Record<string, unknown> {
  return {
    taskId: "t1",
    agentId: "a1",
    runId: "run-1",
    tenantId: "tenant-1",
    principalId: "user-1",
    effectiveScopes: [],
    status: "waiting_for_user",
    step: 3,
    messages: [],
    actions: [],
    observations: [],
    variables: { key: "value" },
    failureCount: 0,
    toolCallCount: 2,
    schemaVersion: "2026-05-28.1",
    createdAt: NOW,
    updatedAt: NOW,
    version: 7
  };
}

describe("migrateAgentState", () => {
  it("upgrades a 2026-05-28.1 state to the current schema, preserving content", () => {
    const migrated: AgentState = migrateAgentState(legacyState());
    expect(migrated.schemaVersion).toBe(AGENT_KERNEL_SCHEMA_VERSION);
    expect(migrated).toMatchObject({
      runId: "run-1",
      status: "waiting_for_user",
      step: 3,
      toolCallCount: 2,
      variables: { key: "value" },
      version: 7
    });
  });

  it("returns current-version states unchanged", () => {
    const current = { ...legacyState(), schemaVersion: AGENT_KERNEL_SCHEMA_VERSION };
    expect(migrateAgentState(current)).toMatchObject({
      schemaVersion: AGENT_KERNEL_SCHEMA_VERSION
    });
  });

  it("hard-fails on unknown versions and non-object payloads", () => {
    expect(() => migrateAgentState({ ...legacyState(), schemaVersion: "1999-01-01.1" })).toThrow(
      /no migration path/
    );
    expect(() => migrateAgentState(null)).toThrow();
  });
});
