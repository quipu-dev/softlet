import { describe, expect, it } from "vitest";
import {
  AgentEngine,
  BasicPolicy,
  InMemoryObserver,
  InMemoryStateStore,
  createIncrementingIdGenerator,
  type Action,
  type AgentContext,
  type AgentState,
  type Planner
} from "../index.js";

const NOW = "2026-07-12T00:00:00.000Z";
const HOST = {
  tenantId: "t",
  principal: { id: "u", type: "user" as const, tenantId: "t" },
  effectiveScopes: [],
  traceId: "x"
};
const AGENT = {
  id: "a",
  name: "A",
  role: "worker",
  goal: "g",
  instructions: "i",
  tools: [],
  maxSteps: 20
};

/** Emits N thoughts (non-progress) then a final answer echoing latest user msg. */
class ThoughtThenAnswer implements Planner {
  #left: number;
  constructor(thoughts: number) {
    this.#left = thoughts;
  }
  plan(context: AgentContext): Action {
    if (this.#left > 0) {
      this.#left -= 1;
      return { id: "", type: "thought", content: "thinking", createdAt: "" } as Action;
    }
    const lastUser = [...context.recentMessages].reverse().find((m) => m.role === "user");
    return {
      id: "",
      type: "final_answer",
      content: lastUser ? `heard: ${lastUser.content}` : "done",
      createdAt: ""
    } as Action;
  }
}

describe("mid-run steering", () => {
  it("resume accepts a userMessage on a still-running-but-parked run and threads it to the planner", async () => {
    // Park the run at waiting_for_schedule via a schedule action, then steer.
    const store = new InMemoryStateStore();
    const observer = new InMemoryObserver();
    const engine = new AgentEngine({
      planner: {
        plan: (context: AgentContext): Action => {
          const steered = [...context.recentMessages].reverse().find((m) => m.role === "user");
          if (steered) {
            return {
              id: "",
              type: "final_answer",
              content: `heard: ${steered.content}`,
              createdAt: ""
            } as Action;
          }
          return { id: "", type: "schedule", resumeAfterMs: 1000, createdAt: "" } as Action;
        }
      },
      policy: new BasicPolicy({ maxSteps: 20, allowedTools: [] }),
      stateStore: store,
      observer,
      idGenerator: createIncrementingIdGenerator("id"),
      clock: { now: () => NOW }
    });
    const t1 = await engine.run({ agent: AGENT, task: { id: "t1", input: "go" }, host: HOST });
    expect(t1.status).toBe("waiting_for_schedule");

    const t2 = await engine.resume({
      runId: t1.state.runId,
      agent: AGENT,
      task: { id: "t1", input: "go" },
      host: HOST,
      userMessage: "skip the docs section"
    });
    expect(t2.status).toBe("completed");
    expect(t2.status === "completed" && t2.output).toBe("heard: skip the docs section");
    expect(observer.events.some((e) => e.type === "user_message")).toBe(true);
  });

  it("resume on a waiting_for_approval run appends the message without leaving approval", async () => {
    // Build a run parked on approval, then resume with a message (guidance) —
    // it must record the message but NOT resume the loop (approval still owed).
    const store = new InMemoryStateStore();
    const engine = new AgentEngine({
      planner: new ThoughtThenAnswer(0),
      policy: new BasicPolicy({ maxSteps: 20, allowedTools: [] }),
      stateStore: store,
      idGenerator: createIncrementingIdGenerator("id"),
      clock: { now: () => NOW }
    });
    // craft a waiting_for_approval state directly
    const created = await store.create({
      agent: AGENT,
      task: { id: "t1", input: "go" },
      host: HOST
    });
    const parked: AgentState = {
      ...created,
      status: "waiting_for_approval",
      pendingApproval: {
        id: "ap-1",
        action: {
          id: "act-1",
          type: "tool_call",
          toolName: "x",
          arguments: {},
          createdAt: NOW
        } as Action,
        reason: "needs approval",
        createdAt: NOW
      }
    };
    await store.save(parked);

    const result = await engine.resume({
      runId: created.runId,
      agent: AGENT,
      task: { id: "t1", input: "go" },
      host: HOST,
      userMessage: "fyi: prefer staging"
    });
    expect(result.status).toBe("waiting_for_approval"); // still owes approval
    expect(result.state.messages.some((m) => m.content === "fyi: prefer staging")).toBe(true);
  });
});

describe("dangling tool call reconciliation on resume", () => {
  it("synthesizes a failed observation for a tool_call left without an observation (crash window)", async () => {
    const store = new InMemoryStateStore();
    const engine = new AgentEngine({
      planner: new ThoughtThenAnswer(0),
      policy: new BasicPolicy({ maxSteps: 20, allowedTools: ["x"] }),
      stateStore: store,
      idGenerator: createIncrementingIdGenerator("id"),
      clock: { now: () => NOW }
    });
    const created = await store.create({
      agent: AGENT,
      task: { id: "t1", input: "go" },
      host: HOST
    });
    // Simulate a crash after recording a tool_call action but before its observation.
    const dangling: AgentState = {
      ...created,
      actions: [
        { id: "act-1", type: "tool_call", toolName: "x", arguments: {}, createdAt: NOW } as Action
      ]
    };
    await store.save(dangling);

    const result = await engine.resume({
      runId: created.runId,
      agent: AGENT,
      task: { id: "t1", input: "go" },
      host: HOST
    });
    expect(result.status).toBe("completed");
    const reconciled = result.state.observations.find((o) => o.actionId === "act-1")!;
    expect(reconciled).toBeDefined();
    expect(reconciled.success).toBe(false);
    expect(String(reconciled.error)).toContain("unknown_after_resume");
  });

  it("reconcileDanglingToolCalls:false leaves the dangling tool_call untouched", async () => {
    const store = new InMemoryStateStore();
    const engine = new AgentEngine({
      planner: new ThoughtThenAnswer(0),
      policy: new BasicPolicy({ maxSteps: 20, allowedTools: ["x"] }),
      stateStore: store,
      idGenerator: createIncrementingIdGenerator("id"),
      clock: { now: () => NOW },
      reconcileDanglingToolCalls: false
    });
    const created = await store.create({
      agent: AGENT,
      task: { id: "t1", input: "go" },
      host: HOST
    });
    const dangling: AgentState = {
      ...created,
      actions: [
        { id: "act-1", type: "tool_call", toolName: "x", arguments: {}, createdAt: NOW } as Action
      ]
    };
    await store.save(dangling);
    const result = await engine.resume({
      runId: created.runId,
      agent: AGENT,
      task: { id: "t1", input: "go" },
      host: HOST
    });
    expect(result.status).toBe("completed");
    expect(result.state.observations.some((o) => o.actionId === "act-1")).toBe(false);
  });
});

describe("reflection message injection point", () => {
  it("uses a host-supplied reflectionMessage", async () => {
    const store = new InMemoryStateStore();
    const engine = new AgentEngine({
      planner: new ThoughtThenAnswer(5),
      policy: new BasicPolicy({ maxSteps: 20, allowedTools: [] }),
      stateStore: store,
      idGenerator: createIncrementingIdGenerator("id"),
      clock: { now: () => NOW },
      runBudget: { maxConsecutiveNonProgress: 2, onNonProgress: "reflect", maxReflections: 3 },
      reflectionMessage: (state) => `custom nudge at step ${state.step}`
    });
    const result = await engine.run({ agent: AGENT, task: { id: "t1", input: "go" }, host: HOST });
    expect(result.status).toBe("completed");
    expect(result.state.messages.some((m) => m.content.startsWith("custom nudge at step"))).toBe(
      true
    );
  });
});
