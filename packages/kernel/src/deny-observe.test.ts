import { describe, expect, it } from "vitest";
import { incrementalIds, recordingObserver } from "./test-helpers.js";
import {
  AgentEngine,
  BasicPolicy,
  InMemoryStateStore,
  type Action,
  type AgentContext,
  type Planner
} from "./index.js";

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

function engine(store: InMemoryStateStore): AgentEngine {
  return new AgentEngine({
    planner: new RecoveringPlanner(),
    policy: new BasicPolicy({ maxSteps: 10, allowedTools: [] }), // nothing allowed
    stateStore: store,
    observer: recordingObserver(),
    idGenerator: incrementalIds("id"),
    clock: { now: () => NOW }  });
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

});
