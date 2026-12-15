import { describe, expect, it } from "vitest";
import {
  BasicPolicy,
  InMemoryStateStore,
  NoopMemory,
  ToolRegistry,
  createAgentEngine,
  type AgentEvent
} from "@softlet/kernel";

/**
 * M0 acceptance: the absorbed kernel runs a full task here, on this host,
 * without any upstream package or build config.
 */
describe("kernel engine flow", () => {
  it("walks a fake planner from task_started to task_completed", async () => {
    const events: AgentEvent[] = [];
    const observer = {
      emit: async (event: AgentEvent): Promise<void> => {
        events.push(event);
      }
    };
    const engine = createAgentEngine({
      planner: {
        plan: async () => ({
          id: "action-1",
          type: "final_answer" as const,
          content: "grown",
          createdAt: "2026-12-07T00:00:00.000Z"
        })
      },
      policy: new BasicPolicy({ maxSteps: 4, allowedTools: [] }),
      stateStore: new InMemoryStateStore(),
      toolRegistry: new ToolRegistry(),
      memory: new NoopMemory(),
      observer
    });

    const result = await engine.run({
      agent: {
        id: "agent-1",
        name: "Softlet",
        role: "builder",
        goal: "grow",
        instructions: "",
        tools: [],
        maxSteps: 4
      },
      task: { id: "task-1", input: "add a form" },
      host: {
        tenantId: "instance-1",
        workspaceId: "main",
        principal: { id: "user-1", type: "user", tenantId: "instance-1" },
        effectiveScopes: ["tool.read"],
        traceId: "trace-1"
      }
    });

    expect(result.status).toBe("completed");
    if (result.status === "completed") {
      expect(result.output).toBe("grown");
    }

    const types: AgentEvent["type"][] = events.map((event) => event.type);
    expect(types[0]).toBe("task_started");
    expect(types).toContain("action_selected");
    expect(types.at(-1)).toBe("task_completed");

    // Every emitted event belongs to the run that produced it.
    expect(events.every((event) => event.runId === result.state.runId)).toBe(true);
  });
});
