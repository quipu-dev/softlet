import { describe, expect, it } from "vitest";
import {
  AgentEngine,
  ContextBuilder,
  InMemoryStateStore,
  ToolRegistry,
  createIncrementingIdGenerator,
  createTieredPolicy,
  replayAgentStateFromLog,
  type Action,
  type AgentContext,
  type Planner,
  type ToolDefinition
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
  tools: ["read_doc", "delete_doc", "send_email"],
  maxSteps: 10
};

function tool(name: string, level: ToolDefinition["sideEffectLevel"]): ToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: "object", properties: {} },
    sideEffectLevel: level,
    requiredScopes: [],
    execute: () => ({ ok: true })
  };
}

function registry(): ToolRegistry {
  const r = new ToolRegistry();
  r.register(tool("read_doc", "read"));
  r.register(tool("delete_doc", "destructive"));
  r.register(tool("send_email", "write"));
  return r;
}

describe("providerMetadata round-trips opaque reasoning state", () => {
  it("survives run + replay verbatim on an action", async () => {
    const store = new InMemoryStateStore();
    const signature = { thinkingSignature: "enc:abc123", model: "claude-fable-5" };
    const planner: Planner = {
      plan: (): Action =>
        ({
          id: "",
          type: "final_answer",
          content: "done",
          createdAt: "",
          providerMetadata: signature
        }) as Action
    };
    const engine = new AgentEngine({
      planner,
      policy: createTieredPolicy({ describeTools: registry().describe.bind(registry()) }),
      stateStore: store,
      idGenerator: createIncrementingIdGenerator("id"),
      clock: { now: () => NOW }
    });
    const result = await engine.run({ agent: AGENT, task: { id: "t1", input: "x" }, host: HOST });
    const action = result.state.actions[0] as Action & { providerMetadata?: unknown };
    expect(action.providerMetadata).toEqual(signature);

    const replayed = replayAgentStateFromLog(await store.listLog(result.state.runId), {
      variables: result.state.variables
    });
    const replayedAction = replayed.actions[0] as Action & { providerMetadata?: unknown };
    expect(replayedAction.providerMetadata).toEqual(signature);
  });
});

describe("createTieredPolicy", () => {
  it("maps sideEffectLevel to decisions with fail-closed unknown tools", async () => {
    const policy = createTieredPolicy({ describeTools: registry().describe.bind(registry()) });
    const base = { state: {} as never, agent: AGENT, host: HOST };
    const mk = (toolName: string): Action =>
      ({ id: "a1", type: "tool_call", toolName, arguments: {}, createdAt: NOW }) as Action;

    expect((await policy.validate({ ...base, action: mk("read_doc") })).decision).toBe("allow");
    expect((await policy.validate({ ...base, action: mk("send_email") })).decision).toBe(
      "require_approval"
    );
    expect((await policy.validate({ ...base, action: mk("delete_doc") })).decision).toBe(
      "require_approval"
    );
    const unknown = await policy.validate({ ...base, action: mk("nope") });
    expect(unknown.decision).toBe("deny");
    expect(unknown.reason).toBe("tool_not_found");
    // non-tool actions allowed by default
    const thought = await policy.validate({
      ...base,
      action: { id: "t", type: "thought", content: "x", createdAt: NOW } as Action
    });
    expect(thought.decision).toBe("allow");
  });

  it("honors per-tool overrides", async () => {
    const policy = createTieredPolicy({
      describeTools: registry().describe.bind(registry()),
      tiers: { destructive: "deny" },
      overrides: { read_doc: "require_approval" }
    });
    const base = { state: {} as never, agent: AGENT, host: HOST };
    const mk = (toolName: string): Action =>
      ({ id: "a1", type: "tool_call", toolName, arguments: {}, createdAt: NOW }) as Action;
    expect((await policy.validate({ ...base, action: mk("read_doc") })).decision).toBe(
      "require_approval"
    );
    expect((await policy.validate({ ...base, action: mk("delete_doc") })).decision).toBe("deny");
  });
});

describe("filterTools shapes the offered toolset pre-planning", () => {
  it("hides deny-tier tools from the planner via ContextBuilder", async () => {
    const reg = registry();
    const policy = createTieredPolicy({
      describeTools: reg.describe.bind(reg),
      tiers: { destructive: "deny" }
    });
    const builder = new ContextBuilder({ tools: reg, policy });
    let seen: string[] = [];
    const capturePlanner: Planner = {
      plan: (context: AgentContext): Action => {
        seen = context.availableTools.map((t) => t.name);
        return { id: "", type: "final_answer", content: "done", createdAt: "" } as Action;
      }
    };
    const engine = new AgentEngine({
      planner: capturePlanner,
      policy,
      toolRegistry: reg,
      stateStore: new InMemoryStateStore(),
      idGenerator: createIncrementingIdGenerator("id"),
      clock: { now: () => NOW }
    });
    await engine.run({ agent: AGENT, task: { id: "t1", input: "x" }, host: HOST });
    expect(seen).toContain("read_doc");
    expect(seen).toContain("send_email");
    expect(seen).not.toContain("delete_doc"); // deny-tier hidden
    // ContextBuilder.build applies it too
    const ctx = await builder.build({
      agent: AGENT,
      task: { id: "t1", input: "x" },
      state: await new InMemoryStateStore().create({
        agent: AGENT,
        task: { id: "t1", input: "x" },
        host: HOST
      }),
      host: HOST
    });
    expect(ctx.availableTools.map((t) => t.name)).not.toContain("delete_doc");
  });
});
