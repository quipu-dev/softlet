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

const NOW = "2026-07-11T00:00:00.000Z";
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
  maxSteps: 10
};

class ScriptedPlanner implements Planner {
  #actions: Array<Action | Action[]>;
  constructor(actions: Array<Action | Action[]>) {
    this.#actions = [...actions];
  }
  plan(_context: AgentContext): Action | Action[] {
    return this.#actions.shift()!;
  }
}

function engine(planner: Planner, store: InMemoryStateStore): AgentEngine {
  return new AgentEngine({
    planner,
    policy: new BasicPolicy({ maxSteps: 20, allowedTools: [] }),
    stateStore: store,
    observer: recordingObserver(),
    idGenerator: incrementalIds("stamp"),
    clock: { now: () => NOW }
  });
}

describe("kernel-stamped action identity", () => {
  it("stamps missing id and createdAt from the engine's generator and clock", async () => {
    const store = new InMemoryStateStore();
    const planner = new ScriptedPlanner([
      { id: "", type: "tool_call", toolName: "x", arguments: {}, createdAt: "" } as Action,
      { id: "", type: "final_answer", content: "done", createdAt: "not-a-date" } as Action
    ]);

    const result = await engine(planner, store).run({
      agent: AGENT,
      task: { id: "t1", input: "x" },
      host: HOST
    });

    expect(result.status).toBe("completed");
    for (const action of result.state.actions) {
      expect(action.id).toMatch(/^stamp-/);
      expect(action.createdAt).toBe(NOW);
    }
  });

  it("restamps ids that duplicate an earlier action in the run", async () => {
    const store = new InMemoryStateStore();
    const planner = new ScriptedPlanner([
      { id: "same", type: "tool_call", toolName: "x", arguments: { n: 1 }, createdAt: NOW } as Action,
      { id: "same", type: "tool_call", toolName: "x", arguments: { n: 2 }, createdAt: NOW } as Action,
      { id: "unique", type: "final_answer", content: "done", createdAt: NOW } as Action
    ]);

    const result = await engine(planner, store).run({
      agent: AGENT,
      task: { id: "t1", input: "x" },
      host: HOST
    });

    const ids = result.state.actions.map((action) => action.id);
    expect(new Set(ids).size).toBe(ids.length); // all unique
    expect(ids[0]).toBe("same"); // first claimant keeps its id
    expect(ids[1]).toMatch(/^stamp-/); // duplicate restamped
    expect(ids[2]).toBe("unique"); // well-formed id untouched
  });
});
