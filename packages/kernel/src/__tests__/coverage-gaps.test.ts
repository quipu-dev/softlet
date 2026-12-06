import { describe, expect, it } from "vitest";
import {
  AGENT_KERNEL_SCHEMA_VERSION,
  ContextBuilder,
  InMemoryApprovalStore,
  InMemoryCapabilityRegistry,
  InMemoryMemory,
  PolicyPipeline,
  SessionMemoryExtractor,
  ToolExecutor,
  ToolRegistry,
  createRuleBasedRiskClassifier,
  createSessionMemoryGovernor,
  deriveGoals,
  openGoalCount,
  replayAgentStateFromLog,
  type Action,
  type AgentState,
  type CapabilityDescriptor,
  type ExecutionLogEntry,
  type HostContext,
  type LongTermMemoryManager,
  type MemoryGovernanceInput,
  type PolicyInput,
  type PolicyManager
} from "../index.js";

const ALLOW_POLICY: PolicyManager = {
  validate: async () => ({ decision: "allow", reason: "ok", sources: ["test"] })
};

const TEST_HOST: HostContext = {
  tenantId: "tenant-1",
  workspaceId: "workspace-1",
  principal: { id: "user-1", type: "user", tenantId: "tenant-1" },
  effectiveScopes: []
};

const NOW = "2026-05-28T00:00:00.000Z";

function baseState(overrides: Partial<AgentState> = {}): AgentState {
  return {
    taskId: "task-1",
    agentId: "agent-1",
    runId: "run-1",
    tenantId: "tenant-1",
    workspaceId: "workspace-1",
    principalId: "user-1",
    effectiveScopes: [],
    status: "running",
    step: 0,
    messages: [],
    actions: [],
    observations: [],
    variables: {},
    failureCount: 0,
    toolCallCount: 0,
    schemaVersion: "2026-07-12.1",
    createdAt: NOW,
    updatedAt: NOW,
    version: 1,
    ...overrides
  };
}

describe("deriveGoals edge branches", () => {
  it("does not re-order a repeated push_goal id and ignores unknown complete_goal", () => {
    const actions: Action[] = [
      { id: "g1", type: "push_goal", goal: "first", createdAt: NOW },
      { id: "g1", type: "push_goal", goal: "rewritten", createdAt: NOW },
      { id: "c1", type: "complete_goal", goalId: "does-not-exist", createdAt: NOW }
    ];

    const goals = deriveGoals(actions);
    expect(goals).toHaveLength(1);
    expect(goals[0]).toMatchObject({ id: "g1", statement: "rewritten", status: "open" });
    expect(openGoalCount(actions)).toBe(1);
  });
});

describe("InMemoryApprovalStore missing lookups", () => {
  it("returns undefined for unknown pending and resolution ids", async () => {
    const store = new InMemoryApprovalStore({ clock: () => NOW });
    expect(await store.pending("missing")).toBeUndefined();
    expect(await store.resolution("missing")).toBeUndefined();
  });
});

describe("InMemoryCapabilityRegistry version comparison", () => {
  it("selects the highest version across different segment lengths and tolerates non-numeric parts", () => {
    const registry = new InMemoryCapabilityRegistry();
    registry.register(cap("c", "1.2"));
    registry.register(cap("c", "1.2.1"));
    registry.register(cap("weird", "1.x"));

    const resolved = registry.resolve({ ids: ["c", "weird"] });
    const cVersions = resolved.capabilities.filter((d) => d.id === "c").map((d) => d.version);
    expect(cVersions).toEqual(["1.2.1"]);
    expect(resolved.capabilities.some((d) => d.id === "weird")).toBe(true);
  });
});

describe("PolicyPipeline abstaining rules", () => {
  it("skips rules that return undefined and selects the highest-ranked decision", async () => {
    const pipeline: PolicyManager = new PolicyPipeline({
      rules: [
        { name: "abstain", evaluate: () => undefined },
        {
          name: "allow",
          evaluate: () => ({ decision: "allow", reason: "ok", sources: ["policy"] })
        }
      ]
    });

    const decision = await pipeline.validate({
      action: { id: "a", type: "tool_call", toolName: "echo", arguments: {}, createdAt: NOW },
      state: baseState()
    });
    expect(decision.decision).toBe("allow");
  });
});

describe("createRuleBasedRiskClassifier non-tool actions", () => {
  it("abstains for actions that are not tool calls", () => {
    const classify = createRuleBasedRiskClassifier({ denyTools: ["x"], default: "deny" });
    const input: PolicyInput = {
      action: { id: "t", type: "thought", content: "thinking", createdAt: NOW },
      state: baseState()
    };
    expect(classify(input)).toBeUndefined();
  });
});

describe("createSessionMemoryGovernor outcomes", () => {
  const governanceInput = (observationCount: number): MemoryGovernanceInput => ({
    agent: {
      id: "agent-1",
      name: "A",
      role: "assistant",
      goal: "g",
      instructions: "i",
      tools: [],
      memoryScope: "tenant-1/workspace-1"
    },
    task: { id: "task-1", input: "go" },
    host: {
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      principal: { id: "user-1", type: "user", tenantId: "tenant-1" },
      effectiveScopes: []
    },
    state: baseState({
      observations: Array.from({ length: observationCount }, (_unused, index) => ({
        id: `obs-${index}`,
        actionId: `act-${index}`,
        success: true,
        startedAt: NOW,
        completedAt: NOW
      }))
    }),
    sourceEventIds: ["evt-1"]
  });

  const extractor = () =>
    new SessionMemoryExtractor({
      summarize: async () => "a durable session summary",
      clock: { now: () => NOW },
      idGenerator: { nextId: () => "mem-1" },
      minCompletedToolCalls: 1
    });

  it("skips when the extractor is below threshold", async () => {
    const governor = createSessionMemoryGovernor({
      extractor: extractor(),
      memory: new InMemoryMemory()
    });
    const outcome = await governor.govern(governanceInput(0));
    expect(outcome.status).toBe("skipped");
  });

  it("writes directly when the backend has no proposeWrite", async () => {
    const governor = createSessionMemoryGovernor({
      extractor: extractor(),
      memory: new InMemoryMemory()
    });
    const outcome = await governor.govern(governanceInput(1));
    expect(outcome.status).toBe("written");
  });

  it("routes proposal_only items through proposeWrite (accepted and rejected)", async () => {
    const accepting = fakeLongTermMemory(true);
    const acceptedOutcome = await createSessionMemoryGovernor({
      extractor: extractor(),
      memory: accepting
    }).govern(governanceInput(1));
    expect(acceptedOutcome.status).toBe("written");

    const rejecting = fakeLongTermMemory(false);
    const rejectedOutcome = await createSessionMemoryGovernor({
      extractor: extractor(),
      memory: rejecting
    }).govern(governanceInput(1));
    expect(rejectedOutcome.status).toBe("proposed");
  });
});

describe("ContextBuilder sanitization and capability gaps", () => {
  it("dedupes seed/retrieved memory, surfaces denied+missing capabilities, sanitizes a rich host, and drops empty compacted summaries", async () => {
    const memory = new InMemoryMemory();
    await memory.write({
      id: "m1",
      scope: "tenant-1/workspace-1",
      kind: "fact",
      content: "shared fact",
      createdAt: NOW
    });

    const registry = new InMemoryCapabilityRegistry();
    registry.register(
      cap("needs-cred", "1.0.0", {
        requiredCredentials: [{ id: "cred-x", provider: "p", scope: "s", tenantId: "tenant-1" }]
      })
    );

    const builder = new ContextBuilder({
      memory,
      tools: new ToolRegistry(),
      capabilityRegistry: registry
    });

    const host: HostContext = {
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      principal: {
        id: "user-1",
        type: "user",
        tenantId: "tenant-1",
        displayName: "User One",
        roles: ["admin"],
        metadata: { team: "core" }
      },
      effectiveScopes: ["tool.read"],
      assets: [{ name: "doc", type: "file", description: "a doc", metadata: { size: 10 } }],
      environment: {
        id: "env-1",
        kind: "prod",
        tenantId: "tenant-1",
        workspaceId: "workspace-1",
        networkPolicy: { egress: "deny" },
        sandboxPolicy: { fs: "ro" },
        metadata: { region: "us" }
      },
      metadata: {
        nested: { list: [1, 2], bad: Number.POSITIVE_INFINITY, keep: "yes" }
      }
    };

    const context = await builder.build({
      agent: {
        id: "agent-1",
        name: "A",
        role: "assistant",
        goal: "g",
        instructions: "i",
        tools: [],
        capabilities: ["needs-cred", "not-registered"],
        memoryScope: "tenant-1/workspace-1"
      },
      task: {
        id: "task-1",
        input: "go",
        seedMemory: [
          {
            id: "m1",
            scope: "tenant-1/workspace-1",
            kind: "fact",
            content: "seed wins",
            createdAt: NOW
          }
        ]
      },
      state: baseState({ variables: { compactedContext: { summary: "", boundary: {} } } }),
      host
    });

    // Seed item m1 dedupes the retrieved m1 (one entry, seed content wins).
    expect(context.retrievedMemory.filter((item) => item.id === "m1")).toHaveLength(1);
    expect(context.deniedCapabilities).toEqual([
      { id: "needs-cred", reason: "missing_required_credential:cred-x" }
    ]);
    expect(context.missingCapabilities).toEqual(["not-registered"]);
    expect(context.compactedSummary).toBeUndefined();
    // Non-finite numbers are stripped during host sanitization.
    const sanitizedMeta = context.host.metadata?.nested as Record<string, unknown>;
    expect(sanitizedMeta).toMatchObject({ list: [1, 2], keep: "yes" });
    expect("bad" in sanitizedMeta).toBe(false);
    expect(context.host.environment?.networkPolicy).toEqual({ egress: "deny" });
    expect(context.host.assets?.[0]).toMatchObject({ description: "a doc" });
  });
});

describe("ToolExecutor truncation and timeout", () => {
  it("truncates oversized results with spillover metadata", async () => {
    const registry = new ToolRegistry();
    registry.register({
      name: "big",
      description: "",
      inputSchema: { type: "object", additionalProperties: true },
      sideEffectLevel: "none",
      requiredScopes: [],
      maxResultBytes: 16,
      execute: async () => ({ data: "x".repeat(1000) })
    });
    const executor = new ToolExecutor({ registry, policy: ALLOW_POLICY });

    const observation = await executor.execute({
      action: { id: "a-big", type: "tool_call", toolName: "big", arguments: {}, createdAt: NOW },
      state: baseState(),
      host: TEST_HOST
    });

    expect(observation.success).toBe(true);
    expect((observation.result as { truncated?: boolean }).truncated).toBe(true);
    expect(observation.metadata?.resultTruncated).toBe(true);
  });

  it("aborts a tool that exceeds its timeout", async () => {
    const registry = new ToolRegistry();
    registry.register({
      name: "slow",
      description: "",
      inputSchema: { type: "object", additionalProperties: true },
      sideEffectLevel: "none",
      requiredScopes: [],
      timeoutMs: 5,
      execute: () => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 80))
    });
    const executor = new ToolExecutor({ registry, policy: ALLOW_POLICY });

    const observation = await executor.execute({
      action: { id: "a-slow", type: "tool_call", toolName: "slow", arguments: {}, createdAt: NOW },
      state: baseState(),
      host: TEST_HOST
    });

    expect(observation.success).toBe(false);
    expect(observation.error).toContain("timed out");
  });
});

describe("replayAgentStateFromLog malformed payloads", () => {
  const entry = (
    sequence: number,
    type: ExecutionLogEntry["type"],
    payload: Record<string, unknown>
  ): ExecutionLogEntry => ({
    schemaVersion: AGENT_KERNEL_SCHEMA_VERSION,
    id: `e-${sequence}`,
    runId: "run-1",
    sequence,
    type,
    timestamp: NOW,
    payload: payload as ExecutionLogEntry["payload"],
    principalId: "user-1",
    tenantId: "tenant-1"
  });

  it("ignores malformed approval requests and keeps a terminal status stable", () => {
    const state = replayAgentStateFromLog([
      entry(1, "task_started", { agentId: "agent-1", taskId: "task-1" }),
      // approvalRequest missing required fields -> not applied as pendingApproval
      entry(2, "approval_requested", { approvalRequest: { id: 5 } }),
      entry(3, "task_failed", { error: "boom" }),
      // an observation arriving after failure must not flip status back to running
      entry(4, "observation_recorded", {
        observation: {
          id: "obs-1",
          actionId: "act-1",
          success: true,
          startedAt: NOW,
          completedAt: NOW
        }
      })
    ]);

    expect(state.pendingApproval).toBeUndefined();
    expect(state.status).toBe("failed");
  });
});

function cap(
  id: string,
  version: string,
  overrides: Partial<CapabilityDescriptor> = {}
): CapabilityDescriptor {
  return {
    id,
    kind: "tool",
    version,
    owner: "test",
    description: "test capability",
    inputSchema: {},
    outputSchema: {},
    sideEffectLevel: "none",
    requiredScopes: [],
    requiredCredentials: [],
    runtimeTraits: {},
    costModel: {},
    limits: {},
    auditPolicy: {},
    ...overrides
  };
}

function fakeLongTermMemory(accept: boolean): LongTermMemoryManager {
  return {
    retrieve: async () => [],
    write: async () => undefined,
    proposeWrite: async (candidate) => ({
      accepted: accept,
      reason: accept ? "accepted" : "rejected",
      candidate
    }),
    supersede: async () => ({ oldId: "o", newId: "n", reason: "r" }),
    tombstone: async (id) => ({ id, reason: "r" }),
    explain: async (id) => ({ id, provenance: [] }),
    export: async () => []
  };
}
