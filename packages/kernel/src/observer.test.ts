import { describe, expect, it } from "vitest";
import {
  BasicPolicy,
  NoopObserver,
  createAgentEngine,
  type AgentEvent,
  type AgentRunInput,
  type Planner
} from "./index.js";
import { recordingObserver } from "./test-helpers.js";

const NOW = "2026-05-28T00:00:00.000Z";

function event(id: string): AgentEvent {
  return {
    id,
    runId: "run-1",
    type: "task_started",
    timestamp: NOW,
    payload: {},
    principalId: "user-1",
    tenantId: "tenant-1"
  };
}

function runInput(): AgentRunInput {
  return {
    agent: {
      id: "agent-1",
      name: "Agent",
      role: "assistant",
      goal: "finish",
      instructions: "finish",
      tools: [],
      maxSteps: 4
    },
    task: { id: "task-1", input: "go" },
    host: {
      tenantId: "tenant-1",
      principal: { id: "user-1", type: "user", tenantId: "tenant-1" },
      effectiveScopes: []
    }
  };
}

const finalAnswerPlanner: Planner = {
  plan: () => ({ id: "a-1", type: "final_answer", content: "done", createdAt: NOW })
};

describe("NoopObserver", () => {
  it("accepts events and resolves", async () => {
    await expect(new NoopObserver().emit(event("e-1"))).resolves.toBeUndefined();
  });
});

describe("engine emission", () => {
  it("emits run events to the per-run observer", async () => {
    const sink = recordingObserver();
    const engine = createAgentEngine({
      planner: finalAnswerPlanner,
      policy: new BasicPolicy({ maxSteps: 4, allowedTools: [] })
    });

    const result = await engine.run({ ...runInput(), observer: sink });

    expect(result.status).toBe("completed");
    const types = sink.events.map((e) => e.type);
    expect(types).toContain("task_started");
    expect(types).toContain("task_completed");
  });

  it("emits to an instance-level observer as well", async () => {
    const instanceSink = recordingObserver();
    const runSink = recordingObserver();
    const engine = createAgentEngine({
      planner: finalAnswerPlanner,
      policy: new BasicPolicy({ maxSteps: 4, allowedTools: [] }),
      observer: instanceSink
    });

    await engine.run({ ...runInput(), observer: runSink });

    expect(instanceSink.events.some((e) => e.type === "task_completed")).toBe(true);
    expect(runSink.events.some((e) => e.type === "task_completed")).toBe(true);
  });
});
