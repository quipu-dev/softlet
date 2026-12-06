import { describe, expect, it, vi } from "vitest";
import {
  AGENT_KERNEL_SCHEMA_VERSION,
  ConsoleObserver,
  InMemoryObserver,
  InMemoryStateStore,
  NoopObserver,
  createDefaultClock,
  createIncrementingIdGenerator
} from "../index.js";

const host = {
  tenantId: "tenant-1",
  principal: {
    id: "user-1",
    type: "user" as const,
    tenantId: "tenant-1"
  },
  effectiveScopes: ["tool.read"],
  traceId: "trace-1"
};

describe("state store and observer", () => {
  it("creates state and appends versioned execution log entries", async () => {
    const ids = createIncrementingIdGenerator("id");
    const clock = createDefaultClock();
    const store = new InMemoryStateStore({ idGenerator: ids, clock });
    const state = await store.create({
      agent: {
        id: "agent-1",
        name: "Agent",
        role: "tester",
        goal: "test",
        instructions: "return final",
        tools: []
      },
      task: { id: "task-1", input: "hello" },
      host
    });

    expect(state.runId).toBe("id-1");
    expect(state.status).toBe("running");

    const entries = await store.listLog(state.runId);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.schemaVersion).toBe(AGENT_KERNEL_SCHEMA_VERSION);
    expect(entries[0]?.type).toBe("task_started");
  });

  it("shares immutable transcript elements across snapshots but isolates variables", async () => {
    // Actions/observations/messages are immutable once appended, so save/load
    // snapshots share the elements (O(count) pointer work, not a deep clone of
    // the whole growing transcript). Mutable leaves (variables) stay isolated.
    const store = new InMemoryStateStore();
    const state = await store.create({
      agent: {
        id: "agent-1",
        name: "Agent",
        role: "tester",
        goal: "test",
        instructions: "return final",
        tools: []
      },
      task: { id: "task-1", input: "hello" },
      host
    });

    const action = {
      id: "action-1",
      type: "thought" as const,
      content: "thinking",
      createdAt: state.createdAt
    };
    const saved = await store.save({
      ...state,
      actions: [action],
      variables: { key: "value" }
    });
    const loaded = await store.load(state.runId);

    expect(loaded.actions[0]).toBe(saved.actions[0]); // shared immutable element
    expect(loaded.actions).not.toBe(saved.actions); // containers still copied
    expect(loaded.variables).toEqual({ key: "value" });
    loaded.variables.key = "mutated";
    await expect(store.load(state.runId)).resolves.toMatchObject({
      variables: { key: "value" } // variables stay deep-isolated
    });
  });

  it("detects version conflicts", async () => {
    const store = new InMemoryStateStore();
    const state = await store.create({
      agent: {
        id: "agent-1",
        name: "Agent",
        role: "tester",
        goal: "test",
        instructions: "return final",
        tools: []
      },
      task: { id: "task-1", input: "hello" },
      host
    });

    await expect(store.save({ ...state, version: 100 })).rejects.toMatchObject({
      code: "STATE_VERSION_CONFLICT"
    });
  });

  it("records observer events in order", async () => {
    const observer = new InMemoryObserver();
    await observer.emit({
      id: "event-1",
      runId: "run-1",
      type: "task_started",
      timestamp: "2026-05-28T00:00:00.000Z",
      payload: {},
      principalId: "user-1",
      tenantId: "tenant-1",
      traceId: "trace-1"
    });
    await observer.emit({
      id: "event-2",
      runId: "run-1",
      type: "task_completed",
      timestamp: "2026-05-28T00:00:01.000Z",
      payload: {},
      principalId: "user-1",
      tenantId: "tenant-1",
      traceId: "trace-1"
    });
    expect(observer.events.map((event) => event.id)).toEqual(["event-1", "event-2"]);
  });

  it("treats observer failures as best-effort for state and log writes", async () => {
    const observer = {
      emit: async () => {
        throw new Error("observer down");
      }
    };
    const store = new InMemoryStateStore({ observer });
    const state = await store.create({
      agent: {
        id: "agent-1",
        name: "Agent",
        role: "tester",
        goal: "test",
        instructions: "return final",
        tools: []
      },
      task: { id: "task-1", input: "hello" },
      host
    });

    await expect(store.load(state.runId)).resolves.toMatchObject({
      runId: state.runId
    });
    await expect(store.listLog(state.runId)).resolves.toMatchObject([{ type: "task_started" }]);
  });

  it("throws run-not-found errors for missing state and log operations", async () => {
    const store = new InMemoryStateStore();

    await expect(store.load("missing-run")).rejects.toMatchObject({
      code: "RUN_NOT_FOUND",
      details: { runId: "missing-run" }
    });
    await expect(
      store.save({
        taskId: "task-1",
        agentId: "agent-1",
        runId: "missing-run",
        tenantId: "tenant-1",
        principalId: "user-1",
        effectiveScopes: [],
        status: "running",
        step: 0,
        messages: [],
        actions: [],
        observations: [],
        variables: {},
        failureCount: 0,
        toolCallCount: 0,
        schemaVersion: AGENT_KERNEL_SCHEMA_VERSION,
        createdAt: "2026-05-28T00:00:00.000Z",
        updatedAt: "2026-05-28T00:00:00.000Z",
        version: 1
      })
    ).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
    await expect(
      store.appendLog({
        id: "event-1",
        runId: "missing-run",
        type: "state_snapshot",
        timestamp: "2026-05-28T00:00:00.000Z",
        payload: {},
        principalId: "user-1",
        tenantId: "tenant-1"
      })
    ).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
    await expect(store.listLog("missing-run")).rejects.toMatchObject({
      code: "RUN_NOT_FOUND"
    });
  });

  it("stamps schemaVersion on newly created state and rejects schema mismatches on save", async () => {
    const store = new InMemoryStateStore();
    const state = await store.create({
      agent: {
        id: "agent-1",
        name: "A",
        role: "r",
        goal: "g",
        instructions: "i",
        tools: []
      },
      task: { id: "task-1", input: "test" },
      host: {
        tenantId: "tenant-1",
        principal: { id: "user-1", type: "user" as const, tenantId: "tenant-1" },
        effectiveScopes: []
      }
    });

    // Created state carries the current schema version
    expect(state.schemaVersion).toBe(AGENT_KERNEL_SCHEMA_VERSION);

    // Saving with the wrong schema version rejects with STATE_SCHEMA_MISMATCH
    const staleState = {
      ...state,
      schemaVersion: "old-version" as typeof AGENT_KERNEL_SCHEMA_VERSION
    };
    await expect(store.save(staleState)).rejects.toMatchObject({
      code: "STATE_SCHEMA_MISMATCH"
    });
  });

  it("queryLogs filters by type, afterSequence, limit, and offset", async () => {
    const store = new InMemoryStateStore({
      idGenerator: createIncrementingIdGenerator("id"),
      clock: { now: () => "2026-05-28T00:00:00.000Z" }
    });
    const state = await store.create({
      agent: { id: "a1", name: "A", role: "r", goal: "g", instructions: "i", tools: [] },
      task: { id: "t1", input: "test" },
      host: {
        tenantId: "tenant-1",
        principal: { id: "u1", type: "user" as const, tenantId: "tenant-1" },
        effectiveScopes: []
      }
    });

    // Append a mix of event types
    await store.appendLog({
      id: "e1",
      runId: state.runId,
      type: "context_built",
      timestamp: "2026-05-28T00:00:00.000Z",
      payload: {},
      principalId: "u1",
      tenantId: "tenant-1"
    });
    await store.appendLog({
      id: "e2",
      runId: state.runId,
      type: "action_selected",
      timestamp: "2026-05-28T00:00:00.000Z",
      payload: {},
      principalId: "u1",
      tenantId: "tenant-1"
    });
    await store.appendLog({
      id: "e3",
      runId: state.runId,
      type: "tool_started",
      timestamp: "2026-05-28T00:00:00.000Z",
      payload: {},
      principalId: "u1",
      tenantId: "tenant-1"
    });
    await store.appendLog({
      id: "e4",
      runId: state.runId,
      type: "tool_completed",
      timestamp: "2026-05-28T00:00:00.000Z",
      payload: {},
      principalId: "u1",
      tenantId: "tenant-1"
    });
    await store.appendLog({
      id: "e5",
      runId: state.runId,
      type: "action_selected",
      timestamp: "2026-05-28T00:00:00.000Z",
      payload: {},
      principalId: "u1",
      tenantId: "tenant-1"
    });

    // Filter by type
    const actionLogs = await store.queryLogs(state.runId, { types: ["action_selected"] });
    expect(actionLogs).toHaveLength(2);
    expect(actionLogs.every((e) => e.type === "action_selected")).toBe(true);

    // afterSequence: task_started = 1 (created on store.create), e1=2, so afterSequence:2 skips first 2
    const allLogs = await store.listLog(state.runId);
    const afterFirst = await store.queryLogs(state.runId, { afterSequence: 2 });
    expect(afterFirst.length).toBe(allLogs.length - 2);

    // limit
    const limited = await store.queryLogs(state.runId, { limit: 2 });
    expect(limited).toHaveLength(2);

    // offset + limit pagination
    const page1 = await store.queryLogs(state.runId, { limit: 2, offset: 0 });
    const page2 = await store.queryLogs(state.runId, { limit: 2, offset: 2 });
    expect(page1[0]?.id).not.toBe(page2[0]?.id);

    // empty result
    const none = await store.queryLogs(state.runId, { types: ["task_failed"] });
    expect(none).toHaveLength(0);

    // run not found
    await expect(store.queryLogs("no-such-run", {})).rejects.toMatchObject({
      code: "RUN_NOT_FOUND"
    });
  });

  it("supports noop and console observers", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const event = {
      id: "event-1",
      runId: "run-1",
      type: "task_started" as const,
      timestamp: "2026-05-28T00:00:00.000Z",
      payload: {},
      principalId: "user-1",
      tenantId: "tenant-1"
    };

    await expect(new NoopObserver().emit(event)).resolves.toBeUndefined();
    await new ConsoleObserver().emit(event);

    expect(info).toHaveBeenCalledWith(JSON.stringify(event));
    info.mockRestore();
  });
});
