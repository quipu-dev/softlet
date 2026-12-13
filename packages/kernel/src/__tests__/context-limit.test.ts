import { describe, expect, it } from "vitest";
import {
  BasicPolicy,
  InMemoryStateStore,
  ToolRegistry,
  createAgentEngine,
  type Action,
  type AgentContext,
  type FinalAnswerAction,
  type ToolCallAction
} from "../index.js";

const NOW = "2026-12-07T00:00:00.000Z";

function call(id: string): ToolCallAction {
  return { id, type: "tool_call", toolName: "echo", arguments: { text: id }, createdAt: NOW };
}

function final(id: string): FinalAnswerAction {
  return { id, type: "final_answer", content: "done", createdAt: NOW };
}

async function run(contextLimit?: number): Promise<number> {
  const registry = new ToolRegistry();
  registry.register({
    name: "echo",
    description: "Echo",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false
    },
    sideEffectLevel: "none",
    requiredScopes: [],
    execute: async (args) => ({ echoed: String(args.text) })
  });

  const actions: Action[] = [
    ...Array.from({ length: 14 }, (_, index) => call(`call-${index}`)),
    final("final")
  ];
  const contexts: AgentContext[] = [];
  const planner = {
    plan: async (context: AgentContext) => {
      contexts.push(context);
      return actions.shift() ?? final("done");
    }
  };
  const engine = createAgentEngine({
    planner,
    policy: new BasicPolicy({ maxSteps: Number.POSITIVE_INFINITY, allowedTools: ["echo"] }),
    stateStore: new InMemoryStateStore(),
    toolRegistry: registry,
    ...(contextLimit === undefined ? {} : { contextLimit })
  });

  const result = await engine.run({
    agent: {
      id: "agent",
      name: "Agent",
      role: "tester",
      goal: "loop",
      instructions: "loop",
      tools: ["echo"],
      maxSteps: 100
    },
    task: { id: "task", input: "loop" },
    host: { tenantId: "t", principal: { id: "u", type: "user", tenantId: "t" }, effectiveScopes: [] }
  });

  expect(result.status).toBe("completed");
  return contexts.at(-1)?.recentObservations.length ?? 0;
}

describe("context limit", () => {
  it("defaults to the kernel's small window", async () => {
    expect(await run()).toBe(10);
  });

  it("keeps the whole run when the host asks for it", async () => {
    expect(await run(1_000_000)).toBe(14);
  });
});
