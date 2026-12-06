import { describe, expect, it } from "vitest";
import {
  AgentEngine,
  BasicPolicy,
  ContextCompactor,
  InMemoryMemory,
  InMemoryObserver,
  InMemoryStateStore,
  RuleBasedPlanner,
  SessionMemoryExtractor,
  ToolRegistry,
  createIncrementingIdGenerator,
  createSessionMemoryGovernor,
  type Agent,
  type AgentContext,
  type HostContext,
  type LongTermMemoryManager,
  type MemoryGovernor,
  type MemoryItem,
  type Message,
  type Task
} from "../index.js";

const NOW = "2026-05-28T00:00:00.000Z";

const agent: Agent = {
  id: "agent-1",
  name: "Agent",
  role: "tester",
  goal: "finish",
  instructions: "answer",
  tools: [],
  maxSteps: 3
};

const task: Task = {
  id: "task-1",
  input: "remember deployment"
};

const host: HostContext = {
  tenantId: "tenant-1",
  workspaceId: "workspace-1",
  principal: {
    id: "user-1",
    type: "user",
    tenantId: "tenant-1"
  },
  effectiveScopes: [],
  traceId: "trace-1"
};

describe("runtime memory and compaction events", () => {
  it("emits memory retrieval and injection events for planner context", async () => {
    const memory = new InMemoryMemory();
    await memory.write({
      id: "memory-1",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact",
      content: "remember deployment uses blue green",
      sourceEventIds: ["event-source"],
      createdAt: NOW,
      score: 1
    });
    const store = new InMemoryStateStore({
      clock: { now: () => NOW },
      idGenerator: createIncrementingIdGenerator("run")
    });
    const engine = new AgentEngine({
      planner: new RuleBasedPlanner([
        {
          when: () => true,
          action: () => ({
            id: "final-1",
            type: "final_answer",
            content: "done",
            createdAt: NOW
          })
        }
      ]),
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: [] }),
      stateStore: store,
      memory,
      toolRegistry: new ToolRegistry(),
      clock: { now: () => NOW },
      idGenerator: createIncrementingIdGenerator("event")
    });

    const result = await engine.run({ agent, task, host });
    expect(result.status).toBe("completed");

    const logs = await store.listLog(result.state.runId);
    expect(logs.map((entry) => entry.type)).toContain("memory_retrieved");
    expect(logs.map((entry) => entry.type)).toContain("memory_injected");
    expect(logs.find((entry) => entry.type === "memory_retrieved")?.payload).toMatchObject({
      count: 1,
      memoryIds: ["memory-1"],
      totalContentBytes: 35
    });
  });

  it("runs configured compaction before planning and records a compact boundary", async () => {
    const store = new InMemoryStateStore({
      clock: { now: () => NOW },
      idGenerator: createIncrementingIdGenerator("run")
    });
    const initial = await store.create({ agent, task, host });
    const message: Message = {
      id: "message-1",
      role: "user",
      content: "long context",
      createdAt: NOW
    };
    await store.save({
      ...initial,
      messages: [message]
    });
    const compactor = new ContextCompactor({
      minMessages: 1,
      summarize: async () => "Compacted useful context."
    });
    const engine = new AgentEngine({
      planner: new RuleBasedPlanner([
        {
          when: () => true,
          action: () => ({
            id: "final-1",
            type: "final_answer",
            content: "done",
            createdAt: NOW
          })
        }
      ]),
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: [] }),
      stateStore: store,
      compactor,
      clock: { now: () => NOW },
      idGenerator: createIncrementingIdGenerator("event")
    });

    const result = await engine.step({
      agent,
      task,
      host,
      runId: initial.runId
    });

    expect(result.status).toBe("completed");
    const logs = await store.listLog(initial.runId);
    expect(logs.map((entry) => entry.type)).toEqual(
      expect.arrayContaining(["compaction_started", "compaction_completed", "compact_boundary"])
    );
    expect(result.state.variables).toMatchObject({
      compactedContext: {
        summary: "Compacted useful context."
      }
    });
  });

  it("treats a compaction failure as non-fatal and counts it for the circuit breaker", async () => {
    const store = new InMemoryStateStore({
      clock: { now: () => NOW },
      idGenerator: createIncrementingIdGenerator("run")
    });
    const initial = await store.create({ agent, task, host });
    await store.save({
      ...initial,
      messages: [{ id: "message-1", role: "user", content: "long context", createdAt: NOW }]
    });
    const compactor = new ContextCompactor({
      minMessages: 1,
      summarize: async () => {
        throw new Error("summarizer unavailable");
      }
    });
    const engine = new AgentEngine({
      planner: new RuleBasedPlanner([
        {
          when: () => true,
          action: () => ({ id: "final-1", type: "final_answer", content: "done", createdAt: NOW })
        }
      ]),
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: [] }),
      stateStore: store,
      compactor,
      clock: { now: () => NOW },
      idGenerator: createIncrementingIdGenerator("event")
    });

    const result = await engine.step({ agent, task, host, runId: initial.runId });

    // The run survives the compaction failure instead of failing.
    expect(result.status).toBe("completed");
    expect(result.state.variables.__compactionFailures).toBe(1);
    const logs = await store.listLog(initial.runId);
    const completed = logs.find((entry) => entry.type === "compaction_completed");
    expect(completed?.payload.status).toBe("failed");
  });

  it("opens the compaction circuit breaker after the configured number of failures", async () => {
    const store = new InMemoryStateStore({
      clock: { now: () => NOW },
      idGenerator: createIncrementingIdGenerator("run")
    });
    const initial = await store.create({ agent, task, host });
    await store.save({
      ...initial,
      messages: [{ id: "message-1", role: "user", content: "long context", createdAt: NOW }],
      variables: { __compactionFailures: 3 }
    });
    let summarizeCalls = 0;
    const compactor = new ContextCompactor({
      minMessages: 1,
      maxConsecutiveFailures: 3,
      summarize: async () => {
        summarizeCalls += 1;
        return "should not be called";
      }
    });
    const engine = new AgentEngine({
      planner: new RuleBasedPlanner([
        {
          when: () => true,
          action: () => ({ id: "final-1", type: "final_answer", content: "done", createdAt: NOW })
        }
      ]),
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: [] }),
      stateStore: store,
      compactor,
      clock: { now: () => NOW },
      idGenerator: createIncrementingIdGenerator("event")
    });

    const result = await engine.step({ agent, task, host, runId: initial.runId });

    expect(result.status).toBe("completed");
    // Circuit open: the summarizer is never invoked.
    expect(summarizeCalls).toBe(0);
    const logs = await store.listLog(initial.runId);
    const completed = logs.find((entry) => entry.type === "compaction_completed");
    expect(completed?.payload).toMatchObject({
      status: "skipped",
      reason: "compaction_circuit_open"
    });
  });

  it("exposes compacted summary on AgentContext so planners can consume it", async () => {
    const store = new InMemoryStateStore({
      clock: { now: () => NOW },
      idGenerator: createIncrementingIdGenerator("run")
    });
    const initial = await store.create({ agent, task, host });
    const message: Message = {
      id: "message-1",
      role: "user",
      content: "long context",
      createdAt: NOW
    };
    await store.save({ ...initial, messages: [message] });

    const capturedContexts: AgentContext[] = [];
    const compactor = new ContextCompactor({
      minMessages: 1,
      summarize: async () => "Prior steps: searched docs."
    });

    const engine = new AgentEngine({
      planner: new RuleBasedPlanner([
        {
          when: (ctx) => {
            capturedContexts.push(structuredClone(ctx));
            return true;
          },
          action: () => ({
            id: "final-1",
            type: "final_answer",
            content: "done",
            createdAt: NOW
          })
        }
      ]),
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: [] }),
      stateStore: store,
      compactor,
      clock: { now: () => NOW },
      idGenerator: createIncrementingIdGenerator("event")
    });

    const result = await engine.step({ agent, task, host, runId: initial.runId });
    expect(result.status).toBe("completed");

    expect(capturedContexts).toHaveLength(1);
    expect(capturedContexts[0]!.compactedSummary).toBe("Prior steps: searched docs.");
  });

  it("returns existing terminal and waiting states without replanning", async () => {
    const store = new InMemoryStateStore({
      clock: { now: () => NOW },
      idGenerator: createIncrementingIdGenerator("run")
    });
    const planner = new RuleBasedPlanner([
      {
        when: () => true,
        action: () => ({
          id: "final-1",
          type: "final_answer",
          content: "should not plan",
          createdAt: NOW
        })
      }
    ]);
    const engine = new AgentEngine({
      planner,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: [] }),
      stateStore: store,
      clock: { now: () => NOW },
      idGenerator: createIncrementingIdGenerator("event")
    });

    const completed = await store.create({ agent, task, host });
    await store.save({
      ...completed,
      status: "completed"
    });
    await expect(engine.step({ agent, task, host, runId: completed.runId })).resolves.toMatchObject(
      {
        status: "completed",
        output: ""
      }
    );

    const stopped = await store.create({ agent, task, host });
    await store.save({
      ...stopped,
      status: "stopped"
    });
    await expect(engine.step({ agent, task, host, runId: stopped.runId })).resolves.toMatchObject({
      status: "stopped",
      reason: "already_stopped"
    });

    const failed = await store.create({ agent, task, host });
    await store.save({
      ...failed,
      status: "failed"
    });
    await expect(engine.step({ agent, task, host, runId: failed.runId })).resolves.toMatchObject({
      status: "failed",
      error: "already_failed"
    });

    const waiting = await store.create({ agent, task, host });
    await store.save({
      ...waiting,
      status: "waiting_for_user"
    });
    await expect(engine.step({ agent, task, host, runId: waiting.runId })).resolves.toMatchObject({
      status: "waiting_for_user",
      output: ""
    });
  });
});

describe("kernel-driven memory governance (Module C)", () => {
  function finalAnswerEngine(memoryGovernor: MemoryGovernor) {
    return new AgentEngine({
      planner: new RuleBasedPlanner([
        {
          when: () => true,
          action: () => ({ id: "final-1", type: "final_answer", content: "done", createdAt: NOW })
        }
      ]),
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: [] }),
      stateStore: new InMemoryStateStore({
        clock: { now: () => NOW },
        idGenerator: createIncrementingIdGenerator("run")
      }),
      memoryGovernor,
      clock: { now: () => NOW },
      idGenerator: createIncrementingIdGenerator("event")
    });
  }

  const sampleItem: MemoryItem = {
    id: "mem-1",
    scope: "tenant-1/workspace-1/agent-1",
    kind: "summary",
    content: "session summary",
    createdAt: NOW
  };

  it("emits memory_written when the governor writes", async () => {
    const observer = new InMemoryObserver();
    const engine = finalAnswerEngine({
      async govern() {
        return { status: "written", item: sampleItem, reason: "agent_write" };
      }
    });

    const result = await engine.run({ agent, task, host, observer });
    expect(result.status).toBe("completed");
    const written = observer.events.find((e) => e.type === "memory_written");
    expect(written?.payload).toMatchObject({ memoryId: "mem-1", reason: "agent_write" });
  });

  it("emits memory_write_proposed when the governor proposes", async () => {
    const observer = new InMemoryObserver();
    const engine = finalAnswerEngine({
      async govern() {
        return { status: "proposed", item: sampleItem, reason: "needs_review" };
      }
    });

    await engine.run({ agent, task, host, observer });
    const proposed = observer.events.find((e) => e.type === "memory_write_proposed");
    expect(proposed?.payload).toMatchObject({ memoryId: "mem-1", reason: "needs_review" });
  });

  it("emits nothing when the governor skips, and never fails a completed run if it throws", async () => {
    const observer = new InMemoryObserver();
    const skipEngine = finalAnswerEngine({
      async govern() {
        return { status: "skipped", reason: "below_threshold" };
      }
    });
    await skipEngine.run({ agent, task, host, observer });
    expect(observer.events.some((e) => e.type === "memory_written")).toBe(false);
    expect(observer.events.some((e) => e.type === "memory_write_proposed")).toBe(false);

    const throwObserver = new InMemoryObserver();
    const throwEngine = finalAnswerEngine({
      async govern() {
        throw new Error("governor down");
      }
    });
    const result = await throwEngine.run({ agent, task, host, observer: throwObserver });
    expect(result.status).toBe("completed");
  });

  it("reference governor proposes a proposal_only summary through a LongTermMemoryManager", async () => {
    const proposed: MemoryItem[] = [];
    const longTermMemory: LongTermMemoryManager = {
      async retrieve() {
        return [];
      },
      async write() {
        /* not used in this path */
      },
      async proposeWrite(candidate) {
        proposed.push(candidate);
        return { accepted: false, reason: "needs_human_review", candidate };
      },
      async supersede(oldId, replacement) {
        return { oldId, newId: replacement.id, reason: "n/a" };
      },
      async tombstone(id) {
        return { id, reason: "n/a" };
      },
      async explain(id) {
        return { id, provenance: [] };
      },
      async export() {
        return [];
      }
    };

    const governor = createSessionMemoryGovernor({
      extractor: new SessionMemoryExtractor({
        minCompletedToolCalls: 0,
        summarize: async () => "Summarized the session.",
        clock: { now: () => NOW },
        idGenerator: createIncrementingIdGenerator("memory")
      }),
      memory: longTermMemory
    });

    const observer = new InMemoryObserver();
    const engine = finalAnswerEngine(governor);
    await engine.run({ agent, task, host, observer });

    // SessionMemoryExtractor stamps writePolicy "proposal_only", so the reference
    // governor routes it through proposeWrite, which here defers to a human.
    expect(proposed).toHaveLength(1);
    expect(proposed[0]?.writePolicy).toBe("proposal_only");
    expect(observer.events.some((e) => e.type === "memory_write_proposed")).toBe(true);
  });
});
