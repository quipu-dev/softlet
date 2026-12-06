import { describe, expect, it } from "vitest";
import {
  FakePlanner,
  BasicPolicy,
  InMemoryStateStore,
  createAgentEngine,
  createIncrementingIdGenerator,
  replayAgentStateFromLog,
  type Action,
  type Agent,
  type Clock,
  type HostContext,
  type RunBudget,
  type Task
} from "../index.js";

const NOW = "2026-05-28T00:00:00.000Z";

function fixedClock(): Clock {
  return { now: () => NOW };
}

function agent(): Agent {
  return {
    id: "agent-1",
    name: "Agent",
    role: "tester",
    goal: "complete task",
    instructions: "Run.",
    tools: []
  };
}

function task(): Task {
  return { id: "task-1", input: "hello" };
}

function host(): HostContext {
  return {
    tenantId: "tenant-1",
    principal: { id: "user-1", type: "user", tenantId: "tenant-1" },
    effectiveScopes: ["tool.read"],
    traceId: "trace-1"
  };
}

function thought(i: number): Action {
  return { id: `t${i}`, type: "thought", content: `thinking ${i}`, createdAt: NOW };
}

function finalAnswer(content = "done"): Action {
  return { id: "final", type: "final_answer", content, createdAt: NOW };
}

function schedule(overrides: Partial<Action & { type: "schedule" }> = {}): Action {
  return { id: "s1", type: "schedule", createdAt: NOW, ...overrides } as Action;
}

function engine(actions: Action[], store: InMemoryStateStore) {
  return createAgentEngine({
    planner: new FakePlanner(actions),
    policy: new BasicPolicy({ maxSteps: 50, allowedTools: [] }),
    stateStore: store,
    clock: fixedClock(),
    idGenerator: createIncrementingIdGenerator("e")
  });
}

async function run(actions: Action[], budget?: RunBudget) {
  const store = new InMemoryStateStore({ clock: fixedClock() });
  const result = await engine(actions, store).run({
    agent: agent(),
    task: task(),
    host: host(),
    budget
  });
  const log = await store.listLog(result.state.runId);
  return { result, types: log.map((e) => e.type), store };
}

// --- B: stall -> reflection (self-correction) ------------------------------

describe("stall reflection (self-correction)", () => {
  it("injects a reflection then completes when the planner recovers", async () => {
    const { result, types } = await run([thought(1), thought(2), finalAnswer()], {
      maxConsecutiveNonProgress: 2,
      onNonProgress: "reflect",
      maxReflections: 1
    });

    expect(result.status).toBe("completed");
    expect(types.filter((t) => t === "reflection_injected")).toHaveLength(1);
    expect(result.state.messages.filter((m) => m.content.includes("stuck"))).toHaveLength(1);
  });

  it("stops once reflections are exhausted", async () => {
    const thoughts = Array.from({ length: 8 }, (_, i) => thought(i));
    const { result, types } = await run(thoughts, {
      maxConsecutiveNonProgress: 2,
      onNonProgress: "reflect",
      maxReflections: 1
    });

    expect(result.status).toBe("stopped");
    if (result.status === "stopped") {
      expect(result.reason).toBe("budget_exhausted:max_consecutive_non_progress");
    }
    expect(types.filter((t) => t === "reflection_injected")).toHaveLength(1);
  });

  it("does not reflect in the default stop mode", async () => {
    const thoughts = Array.from({ length: 5 }, (_, i) => thought(i));
    const { result, types } = await run(thoughts, { maxConsecutiveNonProgress: 2 });

    expect(result.status).toBe("stopped");
    expect(types).not.toContain("reflection_injected");
  });

  it("stops in reflect mode when maxReflections is unset", async () => {
    const thoughts = Array.from({ length: 5 }, (_, i) => thought(i));
    const { result, types } = await run(thoughts, {
      maxConsecutiveNonProgress: 2,
      onNonProgress: "reflect"
    });

    expect(result.status).toBe("stopped");
    expect(types).not.toContain("reflection_injected");
  });
});

// --- C: self-scheduling ----------------------------------------------------

describe("self-scheduling", () => {
  it("yields waiting_for_schedule with a delay request", async () => {
    const { result, types } = await run([schedule({ resumeAfterMs: 1000 })]);

    expect(result.status).toBe("waiting_for_schedule");
    if (result.status === "waiting_for_schedule") {
      expect(result.scheduleRequest.actionId).toBe("s1");
      expect(result.scheduleRequest.resumeAfterMs).toBe(1000);
      expect(result.scheduleRequest.waitForEvent).toBeUndefined();
    }
    expect(types).toContain("task_scheduled");
  });

  it("supports wait_for_event schedules", async () => {
    const { result } = await run([schedule({ waitForEvent: "inbox.message" })]);
    expect(result.status).toBe("waiting_for_schedule");
    if (result.status === "waiting_for_schedule") {
      expect(result.scheduleRequest.waitForEvent).toBe("inbox.message");
      expect(result.scheduleRequest.resumeAfterMs).toBeUndefined();
    }
  });

  it("records all schedule fields including reason in the event and request", async () => {
    const { result, store } = await run([
      schedule({ resumeAfterMs: 500, waitForEvent: "tick", reason: "cooldown" })
    ]);
    expect(result.status).toBe("waiting_for_schedule");
    if (result.status === "waiting_for_schedule") {
      expect(result.scheduleRequest).toMatchObject({
        actionId: "s1",
        resumeAfterMs: 500,
        waitForEvent: "tick",
        reason: "cooldown"
      });
    }
    const scheduled = (await store.listLog(result.state.runId)).find(
      (e) => e.type === "task_scheduled"
    );
    expect(scheduled?.payload).toMatchObject({
      actionId: "s1",
      resumeAfterMs: 500,
      waitForEvent: "tick",
      reason: "cooldown"
    });
  });

  it("returns an empty request when a waiting_for_schedule state lacks a schedule action", async () => {
    const store = new InMemoryStateStore({ clock: fixedClock() });
    const eng = engine([finalAnswer()], store);
    const created = await eng.step({ agent: agent(), task: task(), host: host() });
    // Corrupt the state into waiting_for_schedule with no schedule action recorded.
    const loaded = await store.load(created.state.runId);
    await store.save({ ...loaded, status: "waiting_for_schedule" });
    const remapped = await eng.resume({
      agent: agent(),
      task: task(),
      host: host(),
      runId: created.state.runId
    });
    expect(remapped.status).toBe("waiting_for_schedule");
    if (remapped.status === "waiting_for_schedule") {
      expect(remapped.scheduleRequest.actionId).toBe("");
    }
  });

  it("resumes to completion after the host flips back to running", async () => {
    const store = new InMemoryStateStore({ clock: fixedClock() });
    const eng = engine([schedule({ resumeAfterMs: 1000 }), finalAnswer()], store);

    const waiting = await eng.run({ agent: agent(), task: task(), host: host() });
    expect(waiting.status).toBe("waiting_for_schedule");

    // Host/scheduler flips back to running when the timer fires, then resumes.
    const loaded = await store.load(waiting.state.runId);
    await store.save({ ...loaded, status: "running" });
    const resumed = await eng.resume({
      agent: agent(),
      task: task(),
      host: host(),
      runId: waiting.state.runId
    });
    expect(resumed.status).toBe("completed");
  });

  it("returns the pending schedule when re-entered without flipping status", async () => {
    const store = new InMemoryStateStore({ clock: fixedClock() });
    const eng = engine([schedule({ resumeAfterMs: 1000 })], store);

    const waiting = await eng.run({ agent: agent(), task: task(), host: host() });
    const remapped = await eng.resume({
      agent: agent(),
      task: task(),
      host: host(),
      runId: waiting.state.runId
    });
    expect(remapped.status).toBe("waiting_for_schedule");
    if (remapped.status === "waiting_for_schedule") {
      expect(remapped.scheduleRequest.actionId).toBe("s1");
    }
  });

  it("replays a scheduled run to waiting_for_schedule", async () => {
    const { store, result } = await run([schedule({ resumeAfterMs: 1000 })]);
    const replayed = replayAgentStateFromLog(await store.listLog(result.state.runId));
    expect(replayed.status).toBe("waiting_for_schedule");
  });

  it("ignores task_scheduled when replaying a non-running run", () => {
    const entry = (sequence: number, type: string, payload: Record<string, unknown>) => ({
      schemaVersion: "2026-07-12.1",
      id: `e${sequence}`,
      runId: "run-1",
      sequence,
      type,
      timestamp: NOW,
      payload,
      principalId: "user-1",
      tenantId: "tenant-1"
    });
    const replayed = replayAgentStateFromLog([
      entry(1, "task_started", { agentId: "a", taskId: "t" }),
      entry(2, "task_completed", { output: "done" }),
      entry(3, "task_scheduled", { actionId: "s1", resumeAfterMs: 1000 })
    ] as never);
    expect(replayed.status).toBe("completed");
  });
});
