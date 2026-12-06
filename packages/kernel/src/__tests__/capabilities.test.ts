import { describe, expect, it } from "vitest";
import {
  ContextBuilder,
  InMemoryCapabilityRegistry,
  type Agent,
  type CapabilityDescriptor,
  type LongTermMemoryManager,
  type MemoryItem
} from "../index.js";

const NOW = "2026-05-28T00:00:00.000Z";

function capability(
  id: string,
  overrides: Partial<CapabilityDescriptor> = {}
): CapabilityDescriptor {
  return {
    id,
    kind: "model",
    version: "1.0.0",
    owner: "agent-engine",
    description: `${id} capability`,
    inputSchema: { type: "object" },
    outputSchema: { type: "object" },
    sideEffectLevel: "none",
    requiredScopes: [],
    requiredCredentials: [],
    runtimeTraits: { deterministic: false },
    costModel: { unit: "request" },
    limits: { maxRequests: 10 },
    auditPolicy: { redactPayload: true },
    ...overrides
  };
}

const agent: Agent = {
  id: "agent-1",
  name: "Agent",
  role: "tester",
  goal: "test",
  instructions: "test",
  tools: [],
  capabilities: ["openai.responses"]
};

const task = { id: "task-1", input: "hello" };

const host = {
  tenantId: "tenant-1",
  workspaceId: "workspace-1",
  principal: { id: "user-1", type: "user" as const, tenantId: "tenant-1" },
  effectiveScopes: ["model.invoke"]
};

const hostWithCredentialAndEnvironment = {
  ...host,
  credentialRefs: [
    {
      id: "cred-openai",
      provider: "openai",
      scope: "model.invoke",
      tenantId: "tenant-1",
      workspaceId: "workspace-1"
    }
  ],
  environment: {
    id: "env-1",
    kind: "local-workspace",
    tenantId: "tenant-1",
    workspaceId: "workspace-1"
  }
};

const state = {
  taskId: "task-1",
  agentId: "agent-1",
  runId: "run-1",
  tenantId: "tenant-1",
  workspaceId: "workspace-1",
  principalId: "user-1",
  effectiveScopes: ["model.invoke"],
  status: "running" as const,
  step: 0,
  messages: [],
  actions: [],
  observations: [],
  variables: {},
  failureCount: 0,
  toolCallCount: 0,
  schemaVersion: "2026-07-12.1" as const,
  createdAt: NOW,
  updatedAt: NOW,
  version: 1
};

describe("capabilities", () => {
  it("registers, clones, and filters capability descriptors", () => {
    const registry = new InMemoryCapabilityRegistry();
    const descriptor = capability("openai.responses", {
      runtimeTraits: { streaming: true }
    });

    registry.register(descriptor);
    descriptor.runtimeTraits.streaming = false;

    const first = registry.get({
      id: "openai.responses",
      kind: "model",
      version: "1.0.0"
    });
    expect(first?.runtimeTraits.streaming).toBe(true);
    first!.runtimeTraits.streaming = false;

    expect(
      registry.get({
        id: "openai.responses",
        kind: "model",
        version: "1.0.0"
      })?.runtimeTraits.streaming
    ).toBe(true);
    expect(registry.describe({ kind: "model" }).map((item) => item.id)).toEqual([
      "openai.responses"
    ]);
    expect(registry.describe({ kind: "memory" })).toEqual([]);
    expect(
      registry.get({
        id: "missing",
        kind: "model",
        version: "1.0.0"
      })
    ).toBeUndefined();
    expect(registry.describe({ id: "missing" })).toEqual([]);
    expect(registry.describe({ version: "9.9.9" })).toEqual([]);
  });

  it("exposes only agent-requested capabilities in planner context", async () => {
    const registry = new InMemoryCapabilityRegistry();
    registry.register(capability("openai.responses"));
    registry.register(capability("postgres.memory", { kind: "memory" }));

    const context = await new ContextBuilder({
      capabilityRegistry: registry
    }).build({ agent, task, state, host });

    expect(context.capabilities?.map((item) => item.id)).toEqual(["openai.responses"]);
    context.capabilities![0]!.description = "mutated";

    const nextContext = await new ContextBuilder({
      capabilityRegistry: registry
    }).build({ agent, task, state, host });
    expect(nextContext.capabilities?.[0]?.description).toBe("openai.responses capability");
  });

  it("deduplicates requested capabilities by public id for planner context", async () => {
    const registry = new InMemoryCapabilityRegistry();
    registry.register(capability("shared.id", { kind: "model" }));
    registry.register(capability("shared.id", { kind: "memory" }));

    const context = await new ContextBuilder({
      capabilityRegistry: registry
    }).build({
      agent: { ...agent, capabilities: ["shared.id"] },
      task,
      state,
      host
    });

    expect(context.capabilities?.map((item) => item.id)).toEqual(["shared.id"]);
  });

  it("resolves highest compatible versions, dependencies, credentials, and environment requirements", () => {
    const registry = new InMemoryCapabilityRegistry();
    registry.register(
      capability("openai.responses", {
        version: "1.0.0",
        requiredCredentials: [
          {
            id: "cred-openai",
            provider: "openai",
            scope: "model.invoke",
            tenantId: "tenant-1",
            workspaceId: "workspace-1"
          }
        ],
        requiredEnvironmentKinds: ["local-workspace"],
        dependencies: [{ id: "json-mode", kind: "planner" }]
      })
    );
    registry.register(capability("openai.responses", { version: "2.0.0" }));
    registry.register(
      capability("json-mode", {
        kind: "planner",
        version: "1.0.0"
      })
    );
    registry.register(
      capability("json-mode", {
        kind: "planner",
        version: "1.2.0"
      })
    );

    const resolved = registry.resolve({
      ids: ["openai.responses@1.0.0"],
      host: hostWithCredentialAndEnvironment
    });

    expect(resolved.missing).toEqual([]);
    expect(resolved.denied).toEqual([]);
    expect(resolved.capabilities.map((item) => `${item.id}@${item.version}`)).toEqual([
      "openai.responses@1.0.0",
      "json-mode@1.2.0"
    ]);

    expect(
      registry.resolve({
        ids: ["openai.responses@1.0.0"],
        host
      }).denied
    ).toEqual([
      {
        id: "openai.responses",
        reason: "missing_required_credential:cred-openai"
      }
    ]);

    expect(
      registry.resolve({
        ids: ["missing-capability", "missing-version@1.2.3"],
        host
      }).missing
    ).toEqual(["missing-capability", "missing-version@1.2.3"]);
  });

  it("uses resolved capability dependencies in planner context", async () => {
    const registry = new InMemoryCapabilityRegistry();
    registry.register(
      capability("model-a", {
        version: "1.0.0",
        dependencies: [{ id: "policy-a" }]
      })
    );
    registry.register(capability("policy-a", { kind: "policy", version: "1.0.0" }));

    const context = await new ContextBuilder({
      capabilityRegistry: registry
    }).build({
      agent: { ...agent, capabilities: ["model-a"] },
      task,
      state,
      host
    });

    expect(context.capabilities?.map((item) => item.id)).toEqual(["model-a", "policy-a"]);
  });

  it("handles duplicate dependencies, kind filters, non-semver versions, and environment denials", () => {
    const registry = new InMemoryCapabilityRegistry();
    registry.register(
      capability("root", {
        dependencies: [
          { id: "dep", kind: "policy" },
          { id: "dep", kind: "policy" }
        ]
      })
    );
    registry.register(capability("dep", { kind: "policy", version: "beta" }));
    registry.register(capability("dep", { kind: "memory", version: "9.0.0" }));
    registry.register(
      capability("env-only", {
        requiredEnvironmentKinds: ["remote-vm"]
      })
    );

    expect(
      registry
        .resolve({
          ids: ["root"],
          host
        })
        .capabilities.map((item) => `${item.kind}:${item.id}@${item.version}`)
    ).toEqual(["model:root@1.0.0", "policy:dep@beta"]);

    expect(
      registry.resolve({
        ids: ["env-only"],
        host: hostWithCredentialAndEnvironment
      }).denied
    ).toEqual([
      {
        id: "env-only",
        reason: "missing_required_environment:remote-vm"
      }
    ]);
  });

  it("preserves sanitized environment details in context host", async () => {
    const context = await new ContextBuilder().build({
      agent,
      task,
      state,
      host: {
        ...hostWithCredentialAndEnvironment,
        environment: {
          ...hostWithCredentialAndEnvironment.environment,
          networkPolicy: { allow: ["api"], drop: undefined as never },
          sandboxPolicy: { mode: "read-only" },
          metadata: { fn: (() => undefined) as never, region: "local" }
        }
      }
    });

    expect(context.host.environment).toEqual({
      id: "env-1",
      kind: "local-workspace",
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      networkPolicy: { allow: ["api"] },
      sandboxPolicy: { mode: "read-only" },
      metadata: { region: "local" }
    });
  });

  it("allows long-term memory adapters to expose governed write operations", async () => {
    const written: MemoryItem[] = [];
    const memory: LongTermMemoryManager = {
      retrieve: async () => [],
      write: async (item) => {
        written.push(item);
      },
      proposeWrite: async (candidate) => ({
        accepted: candidate.kind !== "transient",
        reason: candidate.kind === "transient" ? "transient_memory" : "accepted",
        candidate
      }),
      supersede: async (oldId, next, reason) => ({
        oldId,
        newId: next.id,
        reason
      }),
      tombstone: async (id, reason) => ({ id, reason }),
      explain: async (id) => ({ id, provenance: ["event-1"] }),
      export: async () => written
    };

    const item: MemoryItem = {
      id: "memory-1",
      scope: "tenant-1/workspace-1",
      kind: "fact",
      content: "AgentEngine is an SDK",
      sourceEventIds: ["event-1"],
      visibility: "project",
      confidence: 0.9,
      createdAt: NOW
    };

    await memory.write(item);

    await expect(memory.proposeWrite(item, ["event-1"])).resolves.toMatchObject({
      accepted: true,
      reason: "accepted"
    });
    await expect(memory.supersede("memory-0", item, "better fact")).resolves.toEqual({
      oldId: "memory-0",
      newId: "memory-1",
      reason: "better fact"
    });
    await expect(memory.tombstone("memory-1", "privacy")).resolves.toEqual({
      id: "memory-1",
      reason: "privacy"
    });
    await expect(memory.explain("memory-1")).resolves.toEqual({
      id: "memory-1",
      provenance: ["event-1"]
    });
    await expect(memory.export("tenant-1/workspace-1")).resolves.toEqual([item]);
  });
});
