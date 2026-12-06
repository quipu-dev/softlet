import { describe, expect, it } from "vitest";
import { ContextBuilder } from "../context.js";
import {
  AGENT_KERNEL_SCHEMA_VERSION,
  type AgentState,
  type MemoryItem,
  type MemoryManager,
  type MemoryQuery,
  type Message,
  type Observation
} from "../index.js";

const NOW = "2026-06-23T00:00:00.000Z";

/** Memory double that captures the recall query so we can assert what was queried. */
class CapturingMemory implements MemoryManager {
  query?: MemoryQuery;
  async retrieve(query: MemoryQuery): Promise<MemoryItem[]> {
    this.query = query;
    return [];
  }
  async write(): Promise<void> {}
}

function state(overrides: Partial<AgentState> = {}): AgentState {
  return {
    taskId: "t",
    agentId: "a",
    runId: "r",
    tenantId: "tn",
    principalId: "u",
    effectiveScopes: [],
    status: "running",
    step: 0,
    messages: [],
    actions: [],
    observations: [],
    variables: {},
    failureCount: 0,
    toolCallCount: 0,
    schemaVersion: AGENT_KERNEL_SCHEMA_VERSION,
    createdAt: NOW,
    updatedAt: NOW,
    version: 1,
    ...overrides
  };
}

const AGENT = {
  id: "a",
  name: "A",
  role: "r",
  goal: "g",
  instructions: "i",
  tools: [],
  maxSteps: 8
};
const HOST = {
  tenantId: "tn",
  principal: { id: "u", type: "user" as const, tenantId: "tn" },
  effectiveScopes: []
};
const TASK = { id: "t", input: "fix the homepage layout" };

function userMessage(content: string): Message {
  return { id: `m-${content.length}`, role: "user", content, createdAt: NOW };
}
function assistantMessage(content: string): Message {
  return { id: `as-${content.length}`, role: "assistant", content, createdAt: NOW };
}
function observation(result: unknown): Observation {
  return {
    id: `o-${Math.random()}`,
    actionId: "x",
    success: true,
    result: result as Observation["result"],
    startedAt: NOW,
    completedAt: NOW
  };
}

describe("context-driven recall query", () => {
  it("turn 1 (no context) queries exactly task.input — back-compatible", async () => {
    const memory = new CapturingMemory();
    await new ContextBuilder({ memory }).build({
      agent: AGENT,
      task: TASK,
      state: state(),
      host: HOST
    });
    expect(memory.query?.text).toBe("fix the homepage layout");
  });

  it("mid-run query keeps task.input and adds the latest user message + observation snippets", async () => {
    const memory = new CapturingMemory();
    await new ContextBuilder({ memory }).build({
      agent: AGENT,
      task: TASK,
      state: state({
        // newest message is the assistant reply; recall must scan past it to the
        // latest user message.
        messages: [userMessage("now wire the staging DB"), assistantMessage("on it")],
        observations: [observation({ db: "staging connected" })]
      }),
      host: HOST
    });
    const text = memory.query?.text ?? "";
    expect(text).toContain("fix the homepage layout");
    expect(text).toContain("now wire the staging DB");
    expect(text).toContain("staging connected");
  });

  it("does not duplicate the user message when it equals task.input", async () => {
    const memory = new CapturingMemory();
    await new ContextBuilder({ memory }).build({
      agent: AGENT,
      task: TASK,
      state: state({ messages: [userMessage("fix the homepage layout")] }),
      host: HOST
    });
    expect(memory.query?.text).toBe("fix the homepage layout");
  });

  it("skips failed observations and bounds the query to the char budget", async () => {
    const memory = new CapturingMemory();
    const failed: Observation = { ...observation("should be ignored"), success: false };
    await new ContextBuilder({ memory }).build({
      agent: AGENT,
      task: TASK,
      state: state({
        observations: [failed, observation("x".repeat(10_000))]
      }),
      host: HOST
    });
    const text = memory.query?.text ?? "";
    expect(text).not.toContain("should be ignored");
    expect(text.length).toBeLessThanOrEqual(2000);
  });
});
