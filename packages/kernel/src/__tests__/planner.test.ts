import { describe, expect, it } from "vitest";
import {
  FakePlanner,
  RuleBasedPlanner,
  type Action,
  type AgentContext,
  type FinalAnswerAction
} from "../index.js";

const NOW = "2026-05-28T00:00:00.000Z";

function finalAnswer(id: string, content: string): FinalAnswerAction {
  return {
    id,
    type: "final_answer",
    content,
    createdAt: NOW
  };
}

function context(overrides: Partial<AgentContext> = {}): AgentContext {
  return {
    agent: {
      id: "agent-1",
      name: "Agent",
      role: "tester",
      goal: "test",
      instructions: "test",
      tools: []
    },
    task: {
      id: "task-1",
      input: "hello"
    },
    host: {
      tenantId: "tenant-1",
      principal: { id: "user-1", type: "user", tenantId: "tenant-1" },
      effectiveScopes: []
    },
    state: {
      taskId: "task-1",
      agentId: "agent-1",
      runId: "run-1",
      tenantId: "tenant-1",
      principalId: "user-1",
      effectiveScopes: [],
      status: "running",
      step: 0,
      variables: {},
      failureCount: 0,
      toolCallCount: 0,
      createdAt: NOW,
      updatedAt: NOW,
      version: 1
    },
    recentMessages: [],
    recentActions: [],
    recentObservations: [],
    retrievedMemory: [],
    availableTools: [],
    budgets: {
      maxSteps: 3,
      remainingSteps: 3
    },
    ...overrides
  };
}

describe("planner helpers", () => {
  it("queues fake actions by clone and records contexts by clone", async () => {
    const action = finalAnswer("action-1", "original");
    const planner = new FakePlanner();
    planner.push(action);
    action.content = "mutated";

    const inputContext = context();
    const planned = await planner.plan(inputContext);
    inputContext.task.input = "mutated context";

    expect(planned).toMatchObject({
      id: "action-1",
      content: "original"
    });
    expect(planned.type).toBe("final_answer");
    if (planned.type !== "final_answer") {
      throw new Error(`Expected final_answer, got ${planned.type}`);
    }
    planned.content = "changed after planning";
    expect(planner.contexts[0]?.task.input).toBe("hello");
  });

  it("throws when a fake planner has no queued actions", async () => {
    const planner = new FakePlanner();

    await expect(planner.plan(context())).rejects.toThrow("FakePlanner has no queued actions");
  });

  it("selects the first matching rule and clones factory actions", async () => {
    const planner = new RuleBasedPlanner([
      {
        when: () => false,
        action: finalAnswer("action-skip", "skip")
      },
      {
        when: async (input) => input.task.input === "hello",
        action: (input) => finalAnswer("action-rule", input.task.input)
      }
    ]);

    const planned = await planner.plan(context());
    expect(planned.type).toBe("final_answer");
    if (planned.type !== "final_answer") {
      throw new Error(`Expected final_answer, got ${planned.type}`);
    }
    planned.content = "mutated";
    const plannedAgain = await planner.plan(context());

    expect(plannedAgain).toMatchObject({
      id: "action-rule",
      content: "hello"
    });
  });

  it("uses fallback actions and reports missing matches", async () => {
    const fallbackPlanner = new RuleBasedPlanner({
      rules: [],
      fallback: (input) => finalAnswer("action-fallback", input.task.id)
    });
    await expect(fallbackPlanner.plan(context())).resolves.toMatchObject({
      id: "action-fallback",
      content: "task-1"
    });

    const missingPlanner = new RuleBasedPlanner([]);
    await expect(missingPlanner.plan(context())).rejects.toThrow(
      "RuleBasedPlanner found no matching rule"
    );
  });
});
