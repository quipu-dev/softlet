import { describe, expect, it } from "vitest";
import {
  AgentEngine,
  BasicPolicy,
  InMemoryObserver,
  InMemoryStateStore,
  replayAgentStateFromLog,
  type Action,
  type AgentContext,
  type HostContext,
  type Planner,
  type PlannerChunk,
  type TokenUsage,
  type UsageReporter
} from "../index.js";

const NOW = "2026-06-18T00:00:00.000Z";
const HOST: HostContext = {
  tenantId: "t",
  principal: { id: "u", type: "user", tenantId: "t" },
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
  maxSteps: 10
};

function thought(id: string): Action {
  return { id, type: "thought", content: "thinking", createdAt: NOW } as Action;
}
function final(id: string): Action {
  return { id, type: "final_answer", content: "done", createdAt: NOW } as Action;
}

/** Planner that reports a queued usage per plan() call (plan() path). */
class UsagePlanner implements Planner {
  #actions: Action[];
  #usages: TokenUsage[];
  constructor(actions: Action[], usages: TokenUsage[]) {
    this.#actions = [...actions];
    this.#usages = [...usages];
  }
  plan(
    _context: AgentContext,
    _onChunk?: (c: PlannerChunk) => void,
    onUsage?: UsageReporter
  ): Action {
    const usage = this.#usages.shift();
    if (usage !== undefined) {
      onUsage?.(usage);
    }
    return this.#actions.shift()!;
  }
}

/** Planner that reports usage through the planStream path. */
class StreamingUsagePlanner implements Planner {
  #actions: Action[];
  #usages: TokenUsage[];
  constructor(actions: Action[], usages: TokenUsage[]) {
    this.#actions = [...actions];
    this.#usages = [...usages];
  }
  plan(): Action {
    throw new Error("use planStream");
  }
  async *planStream(_context: AgentContext, onUsage?: UsageReporter): AsyncIterable<Action> {
    const usage = this.#usages.shift();
    if (usage !== undefined) {
      onUsage?.(usage);
    }
    yield this.#actions.shift()!;
  }
}

function engine(
  planner: Planner,
  observer: InMemoryObserver,
  store: InMemoryStateStore
): AgentEngine {
  return new AgentEngine({
    planner,
    policy: new BasicPolicy({ maxSteps: 20, allowedTools: [] }),
    stateStore: store,
    observer
  });
}

/** Planner that reports usage and then fails, like an abort mid-stream. */
class FailingUsagePlanner implements Planner {
  plan(_context: AgentContext, _onChunk?: (c: PlannerChunk) => void, onUsage?: UsageReporter): Action {
    onUsage?.({
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      metadata: { estimated: true, attempts: 1 }
    });
    throw new Error("aborted");
  }
}

describe("token usage", () => {
  it("keeps usage reported before a failure", async () => {
    const observer = new InMemoryObserver();
    const store = new InMemoryStateStore();
    const result = await engine(new FailingUsagePlanner(), observer, store).run({
      agent: AGENT,
      task: { id: "t1", input: "x" },
      host: HOST
    });

    expect(result.status).toBe("failed");
    expect(result.state.tokenUsage).toMatchObject({ inputTokens: 100, outputTokens: 20, totalTokens: 120 });
    const usageEvents = observer.events.filter((event) => event.type === "token_usage");
    expect(usageEvents).toHaveLength(1);
    expect(usageEvents[0]!.payload.metadata).toEqual({ estimated: true, attempts: 1 });
  });

  it("emits token_usage events and aggregates state.tokenUsage (plan path)", async () => {
    const observer = new InMemoryObserver();
    const store = new InMemoryStateStore();
    const planner = new UsagePlanner(
      [thought("a1"), final("a2")],
      [
        { inputTokens: 10, outputTokens: 5, totalTokens: 15, model: "m" },
        { inputTokens: 8, outputTokens: 4, totalTokens: 12, model: "m" }
      ]
    );
    const result = await engine(planner, observer, store).run({
      agent: AGENT,
      task: { id: "t1", input: "x" },
      host: HOST
    });

    expect(result.status).toBe("completed");
    expect(result.state.tokenUsage).toEqual({
      inputTokens: 18,
      outputTokens: 9,
      totalTokens: 27,
      model: "m"
    });
    const usageEvents = observer.events.filter((e) => e.type === "token_usage");
    expect(usageEvents).toHaveLength(2);
    expect(usageEvents[0]!.payload).toMatchObject({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15
    });
  });

  it("flows usage through the planStream path", async () => {
    const observer = new InMemoryObserver();
    const store = new InMemoryStateStore();
    const planner = new StreamingUsagePlanner(
      [final("a1")],
      [{ inputTokens: 7, outputTokens: 3, totalTokens: 10 }]
    );
    const result = await engine(planner, observer, store).run({
      agent: AGENT,
      task: { id: "t1", input: "x" },
      host: HOST
    });
    expect(result.state.tokenUsage).toEqual({ inputTokens: 7, outputTokens: 3, totalTokens: 10 });
  });

  it("stops the run when maxTotalTokens is exceeded", async () => {
    const observer = new InMemoryObserver();
    const store = new InMemoryStateStore();
    // 60 tokens/round; budget 50. Round 1 reports 60; round 2 pre-check stops.
    const planner = new UsagePlanner(
      [thought("a1"), thought("a2"), final("a3")],
      [
        { inputTokens: 40, outputTokens: 20, totalTokens: 60 },
        { inputTokens: 40, outputTokens: 20, totalTokens: 60 }
      ]
    );
    const result = await engine(planner, observer, store).run({
      agent: AGENT,
      task: { id: "t1", input: "x" },
      host: HOST,
      budget: { maxTotalTokens: 50 }
    });

    expect(result.status).toBe("stopped");
    const exhausted = observer.events.find((e) => e.type === "budget_exhausted");
    expect(exhausted?.payload.budget).toBe("max_total_tokens");
  });

  it("carries optional buckets only from the calls that reported them", async () => {
    const observer = new InMemoryObserver();
    const store = new InMemoryStateStore();
    const planner = new UsagePlanner(
      [thought("a1"), thought("a2"), final("a3")],
      [
        { inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheReadTokens: 8, uncachedInputTokens: 2, reasoningTokens: 1 },
        // A call from a provider that reports no buckets: it must not drag the
        // cache readings down to "zero hit".
        { inputTokens: 6, outputTokens: 3, totalTokens: 9 },
        { inputTokens: 4, outputTokens: 2, totalTokens: 6, cacheReadTokens: 3, uncachedInputTokens: 1, reasoningTokens: 2 }
      ]
    );
    const result = await engine(planner, observer, store).run({
      agent: AGENT,
      task: { id: "t1", input: "x" },
      host: HOST
    });

    expect(result.state.tokenUsage).toEqual({
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
      cacheReadTokens: 11,
      uncachedInputTokens: 3,
      reasoningTokens: 3
    });
    const usageEvents = observer.events.filter((e) => e.type === "token_usage");
    expect(usageEvents[0]!.payload).toMatchObject({ cacheReadTokens: 8, uncachedInputTokens: 2, reasoningTokens: 1 });
    expect(usageEvents[1]!.payload).not.toHaveProperty("cacheReadTokens");

    const log = await store.listLog(result.state.runId);
    const replayed = replayAgentStateFromLog(log, { variables: result.state.variables });
    expect(replayed.tokenUsage).toEqual(result.state.tokenUsage);
  });

  it("replays token usage so reconstructed state matches live state", async () => {
    const observer = new InMemoryObserver();
    const store = new InMemoryStateStore();
    const planner = new UsagePlanner(
      [thought("a1"), final("a2")],
      [
        { inputTokens: 10, outputTokens: 5, totalTokens: 15, model: "m" },
        { inputTokens: 8, outputTokens: 4, totalTokens: 12, model: "m" }
      ]
    );
    const live = await engine(planner, observer, store).run({
      agent: AGENT,
      task: { id: "t1", input: "x" },
      host: HOST
    });
    const log = await store.listLog(live.state.runId);
    const replayed = replayAgentStateFromLog(log, { variables: live.state.variables });
    expect(replayed.tokenUsage).toEqual(live.state.tokenUsage);
  });
});
