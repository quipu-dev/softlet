import { describe, expect, it } from "vitest";
import {
  AgentEngine,
  BasicPolicy,
  InMemoryObserver,
  InMemoryStateStore,
  createIncrementingIdGenerator,
  replayAgentStateFromLog,
  type Action,
  type AgentContext,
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
  tools: ["forbidden"],
  maxSteps: 10
};

/** Tries a forbidden tool once, then answers using what it observed. */
class RecoveringPlanner implements Planner {
  plan(context: AgentContext): Action {
    const denied = context.recentObservations.find(
      (o) => o.success === false && String(o.error).includes("policy_denied")
    );
    if (denied === undefined) {
      return {
        id: "",
        type: "tool_call",
        toolName: "forbidden",
        arguments: {},
        createdAt: ""
      } as Action;
    }
    return { id: "", type: "final_answer", content: "recovered", createdAt: "" } as Action;
  }
}

function engine(store: InMemoryStateStore, denyBehavior?: "observe" | "fail"): AgentEngine {
  return new AgentEngine({
    planner: new RecoveringPlanner(),
    policy: new BasicPolicy({ maxSteps: 10, allowedTools: [] }), // nothing allowed
    stateStore: store,
    observer: new InMemoryObserver(),
    idGenerator: createIncrementingIdGenerator("id"),
    clock: { now: () => NOW },
    ...(denyBehavior === undefined ? {} : { denyBehavior })
  });
}

describe("policy denial as a recoverable observation", () => {
  it("records the denial as a failed observation and lets the planner recover", async () => {
    const store = new InMemoryStateStore();
    const result = await engine(store).run({
      agent: AGENT,
      task: { id: "t1", input: "x" },
      host: HOST
    });

    expect(result.status).toBe("completed"); // NOT failed — the planner adapted
    expect(result.status === "completed" && result.output).toBe("recovered");
    const denial = result.state.observations.find((o) =>
      String(o.error).includes("policy_denied")
    )!;
    expect(denial.success).toBe(false);
    expect(result.state.failureCount).toBe(1); // denial counts as a failure
    expect(result.state.toolCallCount).toBe(0); // the tool never actually ran
    // the denied action stays in history (it was planned; the log is honest)
    expect(result.state.actions.some((a) => a.type === "tool_call")).toBe(true);
  });

  it("replays the deny-observe round to identical state", async () => {
    const store = new InMemoryStateStore();
    const result = await engine(store).run({
      agent: AGENT,
      task: { id: "t1", input: "x" },
      host: HOST
    });
    const replayed = replayAgentStateFromLog(await store.listLog(result.state.runId), {
      variables: result.state.variables
    });
    expect(replayed.actions.map((a) => a.id)).toEqual(result.state.actions.map((a) => a.id));
    expect(replayed.observations.map((o) => o.id)).toEqual(
      result.state.observations.map((o) => o.id)
    );
    expect(replayed.toolCallCount).toBe(result.state.toolCallCount);
    expect(replayed.failureCount).toBe(result.state.failureCount);
    expect(replayed.status).toBe("completed");
  });

  it("denyBehavior: 'fail' restores the pre-0.9 terminal semantics", async () => {
    const store = new InMemoryStateStore();
    const result = await engine(store, "fail").run({
      agent: AGENT,
      task: { id: "t1", input: "x" },
      host: HOST
    });
    expect(result.status).toBe("failed");
  });

  it("pre-2026-07-12 logs keep the old replay semantics (denied action removed)", () => {
    const legacy = "2026-07-11.1" as const;
    const base = { runId: "run-1", timestamp: NOW, principalId: "u", tenantId: "t" };
    const replayed = replayAgentStateFromLog([
      {
        ...base,
        id: "e1",
        sequence: 1,
        type: "task_started",
        schemaVersion: legacy as never,
        payload: { agentId: "a", taskId: "t1", effectiveScopes: [] }
      },
      {
        ...base,
        id: "e2",
        sequence: 2,
        type: "action_selected",
        schemaVersion: legacy as never,
        payload: {
          action: { id: "a1", type: "tool_call", toolName: "x", arguments: {}, createdAt: NOW }
        }
      },
      {
        ...base,
        id: "e3",
        sequence: 3,
        type: "policy_decision",
        schemaVersion: legacy as never,
        payload: { decision: "deny", actionId: "a1" }
      }
    ]);
    expect(replayed.actions).toHaveLength(0); // old semantics preserved
  });
});
