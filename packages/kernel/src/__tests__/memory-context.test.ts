import { describe, expect, it } from "vitest";
import {
  ContextBuilder,
  ContextCompactor,
  EmbeddingMemory,
  InMemoryMemory,
  NoopMemory,
  SessionMemoryExtractor,
  ToolRegistry,
  type Action,
  type JsonValue,
  type MemoryManager
} from "../index.js";

const agent = {
  id: "agent-1",
  name: "Agent",
  role: "tester",
  goal: "test",
  instructions: "use tools",
  tools: ["echo"],
  maxSteps: 4
};

const task = { id: "task-1", input: "remember project facts" };

const host = {
  tenantId: "tenant-1",
  workspaceId: "workspace-1",
  principal: { id: "user-1", type: "user" as const, tenantId: "tenant-1" },
  effectiveScopes: ["tool.read"],
  traceId: "trace-1"
};

const state = {
  taskId: "task-1",
  agentId: "agent-1",
  runId: "run-1",
  tenantId: "tenant-1",
  workspaceId: "workspace-1",
  principalId: "user-1",
  effectiveScopes: ["tool.read"],
  status: "running" as const,
  step: 1,
  messages: [],
  actions: [],
  observations: [],
  variables: {},
  failureCount: 0,
  toolCallCount: 0,
  schemaVersion: "2026-07-12.1" as const,
  createdAt: "2026-05-28T00:00:00.000Z",
  updatedAt: "2026-05-28T00:00:00.000Z",
  version: 0
};

describe("memory and context", () => {
  it("retrieves scoped memory and describes available tools", async () => {
    const memory = new InMemoryMemory();
    await memory.write({
      id: "memory-1",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact",
      content: "Project facts: Project uses TypeScript",
      createdAt: "2026-05-28T00:00:00.000Z",
      score: 0.9
    });
    await memory.write({
      id: "memory-2",
      scope: "tenant-2/workspace-1/agent-1",
      kind: "fact",
      content: "Other tenant fact",
      createdAt: "2026-05-28T00:00:00.000Z",
      score: 1
    });

    const tools = new ToolRegistry();
    tools.register({
      name: "echo",
      description: "Echo input",
      inputSchema: { type: "object" },
      sideEffectLevel: "none",
      requiredScopes: [],
      execute: async () => ({ ok: true })
    });
    tools.register({
      name: "hidden",
      description: "Hidden tool",
      inputSchema: { type: "object" },
      sideEffectLevel: "none",
      requiredScopes: [],
      execute: async () => ({ ok: true })
    });

    const builder = new ContextBuilder({ memory, tools });
    const context = await builder.build({
      agent,
      task: { ...task, input: "Project facts" },
      state,
      host
    });

    expect(context.host.tenantId).toBe("tenant-1");
    expect(context.retrievedMemory.map((item) => item.content)).toEqual([
      "Project facts: Project uses TypeScript"
    ]);
    expect(context.availableTools.map((tool) => tool.name)).toEqual(["echo"]);
    expect(context.budgets.maxSteps).toBe(4);
    expect(context.budgets.remainingSteps).toBe(3);
  });

  it("strips extra runtime and non-JSON fields from host context", async () => {
    const hostWithRuntimeFields = {
      ...host,
      abortSignal: new AbortController().signal,
      secret: () => "do not include"
    };
    const builder = new ContextBuilder();
    const context = await builder.build({
      agent,
      task,
      state,
      host: hostWithRuntimeFields
    });

    expect(context.host).toEqual(host);
    expect(context.host).not.toHaveProperty("abortSignal");
    expect(context.host).not.toHaveProperty("secret");
  });

  it("deep-sanitizes host metadata to JSON-friendly values", async () => {
    const signal = new AbortController().signal;
    const hostWithUnsafeMetadata = {
      ...host,
      principal: {
        ...host.principal,
        metadata: {
          keep: "principal",
          nested: { ok: true, signal },
          callback: () => "drop"
        }
      },
      credentialRefs: [
        {
          id: "credential-1",
          provider: "test",
          scope: "tool",
          tenantId: "tenant-1",
          metadata: {
            keep: ["credential", 1],
            missing: undefined,
            token: Symbol("drop")
          }
        }
      ],
      metadata: {
        keepString: "value",
        keepNumber: 1,
        keepBoolean: true,
        keepNull: null,
        keepArray: ["a", 2, { ok: true }],
        keepObject: { nested: "value" },
        dropFunction: () => "drop",
        dropUndefined: undefined,
        dropSymbol: Symbol("drop"),
        dropBigInt: BigInt(1),
        dropNaN: Number.NaN,
        dropInfinity: Number.POSITIVE_INFINITY,
        dropDate: new Date("2026-05-28T00:00:00.000Z"),
        dropSignal: signal
      }
    };
    const builder = new ContextBuilder();
    const context = await builder.build({
      agent,
      task,
      state,
      host: hostWithUnsafeMetadata as unknown as typeof host
    });

    expect(context.host.metadata).toEqual({
      keepString: "value",
      keepNumber: 1,
      keepBoolean: true,
      keepNull: null,
      keepArray: ["a", 2, { ok: true }],
      keepObject: { nested: "value" }
    });
    expect(context.host.principal.metadata).toEqual({
      keep: "principal",
      nested: { ok: true }
    });
    expect(context.host.credentialRefs?.[0]?.metadata).toEqual({
      keep: ["credential", 1]
    });
    expect(context.host.metadata).not.toHaveProperty("dropSignal");
  });

  it("preserves safe optional host fields and drops non-plain metadata roots", async () => {
    const builder = new ContextBuilder();
    const context = await builder.build({
      agent,
      task,
      state,
      host: {
        ...host,
        principal: {
          ...host.principal,
          displayName: "User One",
          roles: ["admin"]
        },
        credentialRefs: [
          {
            id: "credential-1",
            provider: "vault",
            scope: "tool",
            tenantId: "tenant-1",
            workspaceId: "workspace-1",
            expiresAt: "2026-06-28T00:00:00.000Z"
          }
        ],
        correlationId: "correlation-1",
        idempotencyKey: "idempotency-1",
        metadata: new Date("2026-05-28T00:00:00.000Z") as unknown as Record<string, never>
      }
    });

    expect(context.host.principal.displayName).toBe("User One");
    expect(context.host.principal.roles).toEqual(["admin"]);
    expect(context.host.credentialRefs).toEqual([
      {
        id: "credential-1",
        provider: "vault",
        scope: "tool",
        tenantId: "tenant-1",
        workspaceId: "workspace-1",
        expiresAt: "2026-06-28T00:00:00.000Z"
      }
    ]);
    expect(context.host.correlationId).toBe("correlation-1");
    expect(context.host.idempotencyKey).toBe("idempotency-1");
    expect(context.host.metadata).toEqual({});
  });

  it("clones memory item optional fields through memory and context boundaries", async () => {
    const memory = new InMemoryMemory();
    await memory.write({
      id: "memory-optional",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "lesson",
      content: "Optional memory fields",
      metadata: { nested: { tags: ["sdk"] } },
      sourceTaskId: "task-source",
      sourceObservationId: "observation-source",
      sourceEventIds: ["event-source"],
      visibility: "project",
      confidence: 0.8,
      writePolicy: "proposal_only",
      embeddingRef: "embedding-source",
      supersedes: "memory-old",
      createdAt: "2026-05-28T00:00:00.000Z",
      expiresAt: "2026-06-28T00:00:00.000Z",
      tombstonedAt: "2026-07-28T00:00:00.000Z",
      score: 0.7
    });

    const retrieved = await memory.retrieve({
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      text: "optional"
    });
    retrieved[0]!.metadata = { mutated: true };

    const builder = new ContextBuilder({ memory });
    const context = await builder.build({
      agent,
      task: { ...task, input: "optional" },
      state,
      host
    });
    context.retrievedMemory[0]!.metadata = { mutatedAgain: true };

    const retrievedAgain = await memory.retrieve({
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      text: "optional"
    });

    expect(context.retrievedMemory[0]).toMatchObject({
      id: "memory-optional",
      kind: "lesson",
      sourceTaskId: "task-source",
      sourceObservationId: "observation-source",
      sourceEventIds: ["event-source"],
      visibility: "project",
      confidence: 0.8,
      writePolicy: "proposal_only",
      embeddingRef: "embedding-source",
      supersedes: "memory-old",
      expiresAt: "2026-06-28T00:00:00.000Z",
      tombstonedAt: "2026-07-28T00:00:00.000Z",
      score: 0.7
    });
    expect(retrievedAgain[0]?.metadata).toEqual({ nested: { tags: ["sdk"] } });
  });

  it("retrieves same-workspace memory sorted by score and bounded by limit", async () => {
    const memory = new InMemoryMemory();
    await memory.write({
      id: "memory-low",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact",
      content: "Low score",
      createdAt: "2026-05-28T00:00:00.000Z",
      score: 0.1
    });
    await memory.write({
      id: "memory-high",
      scope: "tenant-1/workspace-1/agent-2",
      kind: "fact",
      content: "High score",
      createdAt: "2026-05-28T00:00:00.000Z",
      score: 0.9
    });
    await memory.write({
      id: "memory-mid",
      scope: "tenant-1/workspace-1",
      kind: "fact",
      content: "Mid score",
      createdAt: "2026-05-28T00:00:00.000Z",
      score: 0.5
    });
    await memory.write({
      id: "memory-other-workspace",
      scope: "tenant-1/workspace-10/agent-1",
      kind: "fact",
      content: "Other workspace",
      createdAt: "2026-05-28T00:00:00.000Z",
      score: 1
    });
    await memory.write({
      id: "memory-other-tenant",
      scope: "tenant-10/workspace-1/agent-1",
      kind: "fact",
      content: "Other tenant",
      createdAt: "2026-05-28T00:00:00.000Z",
      score: 1
    });

    const items = await memory.retrieve({
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      limit: 2
    });

    expect(items.map((item) => item.content)).toEqual(["High score", "Mid score"]);
  });

  it("filters retrieved memory by query text", async () => {
    const memory = new InMemoryMemory();
    await memory.write({
      id: "memory-ts-low",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact",
      content: "TypeScript agents use strict types",
      createdAt: "2026-05-28T00:00:00.000Z",
      score: 0.4
    });
    await memory.write({
      id: "memory-python",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact",
      content: "Python workers use queues",
      createdAt: "2026-05-28T00:00:00.000Z",
      score: 1
    });
    await memory.write({
      id: "memory-ts-high",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact",
      content: "Project prefers TYPESCRIPT",
      createdAt: "2026-05-28T00:00:00.000Z",
      score: 0.9
    });

    const items = await memory.retrieve({
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      text: "typescript",
      limit: 5
    });

    expect(items.map((item) => item.content)).toEqual([
      "Project prefers TYPESCRIPT",
      "TypeScript agents use strict types"
    ]);
  });

  it("retrieves a fact by term overlap, not full-substring containment", async () => {
    const memory = new InMemoryMemory();
    await memory.write({
      id: "codename",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact",
      content: "The project codename is BLUEJAY.",
      createdAt: "2026-05-28T00:00:00.000Z"
    });
    await memory.write({
      id: "unrelated",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact",
      content: "The office plants need watering.",
      createdAt: "2026-05-28T00:00:00.000Z"
    });

    // A natural-language question shares words with the fact but is NOT a substring.
    const items = await memory.retrieve({
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      text: "What is the project codename?",
      limit: 5
    });

    expect(items.map((item) => item.id)).toEqual(["codename"]);
  });

  it("EmbeddingMemory ranks by cosine similarity via the injected embedder", async () => {
    // Deterministic embedder: vocabulary-count vector (no model needed).
    const vocab = ["cat", "dog", "fish"];
    const embed = (text: string): number[] => {
      const words = text.toLowerCase().split(/[^a-z]+/);
      return vocab.map((v) => words.filter((w) => w === v).length);
    };
    const memory = new EmbeddingMemory({ embed });
    await memory.write({
      id: "cat",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact",
      content: "the cat purrs softly",
      createdAt: "2026-05-28T00:00:00.000Z"
    });
    await memory.write({
      id: "dog",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact",
      content: "the dog barks loudly",
      createdAt: "2026-05-28T00:00:00.000Z"
    });

    const items = await memory.retrieve({
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      text: "tell me about the cat",
      limit: 1
    });
    expect(items.map((item) => item.id)).toEqual(["cat"]);
  });

  it("EmbeddingMemory falls back to score ranking with no query text and honors scope", async () => {
    const embed = (): number[] => [0, 0];
    const memory = new EmbeddingMemory({ embed });
    await memory.write({
      id: "low",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact",
      content: "low",
      createdAt: "2026-05-28T00:00:00.000Z",
      score: 0.1
    });
    await memory.write({
      id: "high",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact",
      content: "high",
      createdAt: "2026-05-28T00:00:00.000Z",
      score: 0.9
    });
    await memory.write({
      id: "other-tenant",
      scope: "tenant-9/workspace-1/agent-1",
      kind: "fact",
      content: "other",
      createdAt: "2026-05-28T00:00:00.000Z",
      score: 1
    });

    const items = await memory.retrieve({ tenantId: "tenant-1", workspaceId: "workspace-1" });
    expect(items.map((item) => item.id)).toEqual(["high", "low"]);
  });

  it("EmbeddingMemory returns 0 similarity for mismatched/empty vectors without crashing", async () => {
    let n = 1;
    const embed = (): number[] => Array.from({ length: n++ }, () => 1); // different lengths
    const memory = new EmbeddingMemory({ embed });
    await memory.write({
      id: "a",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact",
      content: "x",
      createdAt: "2026-05-28T00:00:00.000Z"
    });
    const items = await memory.retrieve({
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      text: "y",
      limit: 5
    });
    expect(items.map((item) => item.id)).toEqual(["a"]); // still returned (sim 0), no throw
  });

  it("EmbeddingMemory yields 0 similarity for a zero-norm embedding without crashing", async () => {
    const embed = (text: string): number[] => (text === "zero" ? [0, 0, 0] : [1, 1, 1]);
    const memory = new EmbeddingMemory({ embed });
    await memory.write({
      id: "z",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact",
      content: "zero",
      createdAt: "2026-05-28T00:00:00.000Z"
    });
    const items = await memory.retrieve({
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      text: "anything",
      limit: 5
    });
    expect(items.map((item) => item.id)).toEqual(["z"]);
  });

  it("always surfaces preferences regardless of query overlap", async () => {
    const memory = new InMemoryMemory();
    await memory.write({
      id: "pref",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "preference",
      content: "Always reply in ALL UPPERCASE.",
      createdAt: "2026-05-28T00:00:00.000Z"
    });
    await memory.write({
      id: "fact",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact",
      content: "Quarterly revenue grew.",
      createdAt: "2026-05-28T00:00:00.000Z"
    });

    // Query overlaps neither item; the preference (standing instruction) still returns.
    const items = await memory.retrieve({
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      text: "say hello to the user",
      limit: 5
    });

    expect(items.map((item) => item.id)).toEqual(["pref"]);
  });

  it("does not filter by text when query text is blank", async () => {
    const memory = new InMemoryMemory();
    await memory.write({
      id: "memory-low",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact",
      content: "Alpha",
      createdAt: "2026-05-28T00:00:00.000Z",
      score: 0.2
    });
    await memory.write({
      id: "memory-high",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact",
      content: "Beta",
      createdAt: "2026-05-28T00:00:00.000Z",
      score: 0.8
    });

    const items = await memory.retrieve({
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      text: "   ",
      limit: 5
    });

    expect(items.map((item) => item.content)).toEqual(["Beta", "Alpha"]);
  });

  it("supports noop memory writes and non-finite retrieval limits", async () => {
    const noop: MemoryManager = new NoopMemory();
    await expect(
      noop.write({
        id: "memory-noop",
        scope: "tenant-1/workspace-1",
        kind: "fact",
        content: "Noop",
        createdAt: "2026-05-28T00:00:00.000Z"
      })
    ).resolves.toBeUndefined();
    await expect(noop.retrieve({ tenantId: "tenant-1" })).resolves.toEqual([]);

    const memory = new InMemoryMemory();
    await memory.write({
      id: "memory-1",
      scope: "tenant-1/workspace-1",
      kind: "fact",
      content: "Alpha",
      createdAt: "2026-05-28T00:00:00.000Z"
    });

    await expect(
      memory.retrieve({
        tenantId: "tenant-1",
        workspaceId: "workspace-1",
        limit: Number.NaN
      })
    ).resolves.toEqual([]);
  });

  it("does not expose mutable stored memory references", async () => {
    const memory = new InMemoryMemory();
    await memory.write({
      id: "memory-1",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact",
      content: "Project facts stay stable",
      metadata: { nested: { status: "original" } },
      createdAt: "2026-05-28T00:00:00.000Z",
      score: 0.9
    });

    const first = await memory.retrieve({
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      text: "Project facts"
    });
    first[0]!.content = "Mutated";
    first[0]!.metadata = { nested: { status: "mutated" } };

    const second = await memory.retrieve({
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      text: "Project facts"
    });

    expect(second[0]?.content).toBe("Project facts stay stable");
    expect(second[0]?.metadata).toEqual({ nested: { status: "original" } });
  });

  it("does not expose mutable retrieved memory through context", async () => {
    const memory = new InMemoryMemory();
    await memory.write({
      id: "memory-1",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact",
      content: "Project facts stay stable",
      createdAt: "2026-05-28T00:00:00.000Z",
      score: 0.9
    });
    const builder = new ContextBuilder({ memory });

    const first = await builder.build({
      agent,
      task: { ...task, input: "Project facts" },
      state,
      host
    });
    first.retrievedMemory[0]!.content = "Mutated";

    const second = await builder.build({
      agent,
      task: { ...task, input: "Project facts" },
      state,
      host
    });

    expect(second.retrievedMemory[0]?.content).toBe("Project facts stay stable");
  });

  it("clones memory returned by custom providers before exposing context", async () => {
    const providerItem = {
      id: "memory-1",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact" as const,
      content: "Provider project facts stay stable",
      metadata: { nested: { status: "original" } },
      createdAt: "2026-05-28T00:00:00.000Z",
      score: 0.9
    };
    const memory = {
      retrieve: async () => [providerItem],
      write: async () => undefined
    };
    const builder = new ContextBuilder({ memory });

    const first = await builder.build({
      agent,
      task: { ...task, input: "project facts" },
      state,
      host
    });
    first.retrievedMemory[0]!.content = "Mutated";
    first.retrievedMemory[0]!.metadata = { nested: { status: "mutated" } };

    const second = await builder.build({
      agent,
      task: { ...task, input: "project facts" },
      state,
      host
    });

    expect(providerItem.content).toBe("Provider project facts stay stable");
    expect(providerItem.metadata).toEqual({ nested: { status: "original" } });
    expect(second.retrievedMemory[0]?.content).toBe("Provider project facts stay stable");
    expect(second.retrievedMemory[0]?.metadata).toEqual({
      nested: { status: "original" }
    });
  });

  it("keeps same memory id isolated across scopes", async () => {
    const memory = new InMemoryMemory();
    await memory.write({
      id: "memory-1",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact",
      content: "Tenant one project facts",
      createdAt: "2026-05-28T00:00:00.000Z",
      score: 0.9
    });
    await memory.write({
      id: "memory-1",
      scope: "tenant-2/workspace-1/agent-1",
      kind: "fact",
      content: "Tenant two project facts",
      createdAt: "2026-05-28T00:00:00.000Z",
      score: 1
    });

    const tenantOne = await memory.retrieve({
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      text: "project facts"
    });
    const tenantTwo = await memory.retrieve({
      tenantId: "tenant-2",
      workspaceId: "workspace-1",
      text: "project facts"
    });

    expect(tenantOne.map((item) => item.content)).toEqual(["Tenant one project facts"]);
    expect(tenantTwo.map((item) => item.content)).toEqual(["Tenant two project facts"]);
  });

  it("limits default context memory to five items ordered by score", async () => {
    const memory = new InMemoryMemory();
    for (let index = 1; index <= 6; index += 1) {
      await memory.write({
        id: `memory-${index}`,
        scope: "tenant-1/workspace-1/agent-1",
        kind: "fact",
        content: `Memory ${index}`,
        createdAt: "2026-05-28T00:00:00.000Z",
        score: index / 10
      });
    }

    const builder = new ContextBuilder({ memory });
    const context = await builder.build({
      agent,
      task: { ...task, input: "Memory" },
      state,
      host
    });

    expect(context.retrievedMemory).toHaveLength(5);
    expect(context.retrievedMemory.map((item) => item.content)).toEqual([
      "Memory 6",
      "Memory 5",
      "Memory 4",
      "Memory 3",
      "Memory 2"
    ]);
  });

  it("normalizes context memory limit", async () => {
    const memory = new InMemoryMemory();
    for (let index = 1; index <= 3; index += 1) {
      await memory.write({
        id: `memory-${index}`,
        scope: "tenant-1/workspace-1/agent-1",
        kind: "fact",
        content: `Memory ${index}`,
        createdAt: "2026-05-28T00:00:00.000Z",
        score: index
      });
    }

    const zero = await new ContextBuilder({ memory, memoryLimit: 0 }).build({
      agent,
      task: { ...task, input: "Memory" },
      state,
      host
    });
    const fractional = await new ContextBuilder({ memory, memoryLimit: 2.8 }).build({
      agent,
      task: { ...task, input: "Memory" },
      state,
      host
    });
    const infinity = await new ContextBuilder({
      memory,
      memoryLimit: Number.POSITIVE_INFINITY
    }).build({
      agent,
      task: { ...task, input: "Memory" },
      state,
      host
    });

    expect(zero.retrievedMemory).toEqual([]);
    expect(fractional.retrievedMemory.map((item) => item.content)).toEqual([
      "Memory 3",
      "Memory 2"
    ]);
    expect(infinity.retrievedMemory).toEqual([]);
  });

  it("keeps only the ten most recent state entries in context", async () => {
    const stateWithHistory = {
      ...state,
      messages: Array.from({ length: 11 }, (_, index) => ({
        id: `message-${index + 1}`,
        role: "user" as const,
        content: `Message ${index + 1}`,
        createdAt: "2026-05-28T00:00:00.000Z"
      })),
      actions: Array.from({ length: 11 }, (_, index) => ({
        id: `action-${index + 1}`,
        type: "tool_call" as const,
        toolName: "echo",
        arguments: {},
        createdAt: "2026-05-28T00:00:00.000Z"
      })),
      observations: Array.from({ length: 11 }, (_, index) => ({
        id: `observation-${index + 1}`,
        actionId: `action-${index + 1}`,
        success: true,
        startedAt: "2026-05-28T00:00:00.000Z",
        completedAt: "2026-05-28T00:00:00.000Z"
      }))
    };

    const builder = new ContextBuilder();
    const context = await builder.build({
      agent,
      task,
      state: stateWithHistory,
      host
    });

    expect(context.recentMessages).toHaveLength(10);
    expect(context.recentMessages[0]?.id).toBe("message-2");
    expect(context.recentActions).toHaveLength(10);
    expect(context.recentActions[0]?.id).toBe("action-2");
    expect(context.recentObservations).toHaveLength(10);
    expect(context.recentObservations[0]?.id).toBe("observation-2");
  });

  it("does not expose full state history through context state", async () => {
    const builder = new ContextBuilder();
    const context = await builder.build({ agent, task, state, host });

    expect(context.state).not.toHaveProperty("messages");
    expect(context.state).not.toHaveProperty("actions");
    expect(context.state).not.toHaveProperty("observations");
  });

  it("clones context state variables and recent messages", async () => {
    const stateWithMutableData = {
      ...state,
      messages: Array.from({ length: 11 }, (_, index) => ({
        id: `message-${index + 1}`,
        role: "user" as const,
        content: `Message ${index + 1}`,
        createdAt: "2026-05-28T00:00:00.000Z",
        metadata: { index }
      })),
      pendingApproval: {
        id: "approval-1",
        action: {
          id: "action-approval",
          type: "tool_call" as const,
          toolName: "echo",
          arguments: { text: "approve" },
          createdAt: "2026-05-28T00:00:00.000Z"
        },
        reason: "needs approval",
        createdAt: "2026-05-28T00:00:00.000Z"
      },
      variables: {
        status: "original",
        nested: { value: "kept" }
      }
    };

    const builder = new ContextBuilder();
    const context = await builder.build({
      agent,
      task,
      state: stateWithMutableData,
      host
    });

    context.state.variables.status = "changed";
    (context.state.variables.nested as { value: string }).value = "changed";
    context.recentMessages[0]!.content = "Changed message";
    context.recentMessages[0]!.metadata = { index: 99 };
    context.state.pendingApproval!.reason = "changed";
    if (context.state.pendingApproval!.action.type !== "tool_call") {
      throw new Error("Expected pending approval tool call");
    }
    context.state.pendingApproval!.action.arguments.text = "changed";

    expect(stateWithMutableData.variables).toEqual({
      status: "original",
      nested: { value: "kept" }
    });
    expect(stateWithMutableData.messages[1]?.content).toBe("Message 2");
    expect(stateWithMutableData.messages[1]?.metadata).toEqual({ index: 1 });
    expect(stateWithMutableData.pendingApproval.reason).toBe("needs approval");
    expect(stateWithMutableData.pendingApproval.action.arguments.text).toBe("approve");
  });

  it("allows a zero recent limit", async () => {
    const stateWithHistory = {
      ...state,
      messages: [
        {
          id: "message-1",
          role: "user" as const,
          content: "Message 1",
          createdAt: "2026-05-28T00:00:00.000Z"
        }
      ],
      actions: [
        {
          id: "action-1",
          type: "tool_call" as const,
          toolName: "echo",
          arguments: {},
          createdAt: "2026-05-28T00:00:00.000Z"
        }
      ],
      observations: [
        {
          id: "observation-1",
          actionId: "action-1",
          success: true,
          startedAt: "2026-05-28T00:00:00.000Z",
          completedAt: "2026-05-28T00:00:00.000Z"
        }
      ]
    };

    const builder = new ContextBuilder({ recentLimit: 0 });
    const context = await builder.build({
      agent,
      task,
      state: stateWithHistory,
      host
    });

    expect(context.recentMessages).toEqual([]);
    expect(context.recentActions).toEqual([]);
    expect(context.recentObservations).toEqual([]);
  });

  it("merges task.seedMemory into retrievedMemory with forced items first and deduplication", async () => {
    const forcedItem = {
      id: "forced-1",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact" as const,
      content: "forced context",
      createdAt: "2026-05-28T00:00:00.000Z"
    };
    const retrievedItem = {
      id: "retrieved-1",
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact" as const,
      content: "retrieved context",
      createdAt: "2026-05-28T00:00:00.000Z"
    };
    const duplicateItem = {
      id: "forced-1", // same id as forcedItem — should be deduplicated
      scope: "tenant-1/workspace-1/agent-1",
      kind: "fact" as const,
      content: "duplicate from memory",
      createdAt: "2026-05-28T00:00:00.000Z"
    };

    const memory = new InMemoryMemory();
    await memory.write(retrievedItem);
    await memory.write(duplicateItem); // same id as forced, different content

    const builder = new ContextBuilder({ memory, tools: new ToolRegistry(), memoryLimit: 10 });

    const ctx = await builder.build({
      agent,
      task: { id: "task-1", input: "context", seedMemory: [forcedItem] },
      state,
      host
    });

    // forced item appears first
    expect(ctx.retrievedMemory[0]?.id).toBe("forced-1");
    expect(ctx.retrievedMemory[0]?.content).toBe("forced context"); // forced wins over duplicate

    // retrieved item appears second
    expect(ctx.retrievedMemory[1]?.id).toBe("retrieved-1");

    // total = 2 (no duplicates)
    expect(ctx.retrievedMemory).toHaveLength(2);
  });

  it("passes host assets through to the planner context", async () => {
    const builder = new ContextBuilder({ tools: new ToolRegistry() });
    const hostWithAssets = {
      tenantId: "tenant-1",
      principal: { id: "user-1", type: "user" as const, tenantId: "tenant-1" },
      effectiveScopes: [],
      assets: [
        {
          name: "schema.sql",
          type: "file",
          description: "Database schema",
          metadata: { version: "1.0", fn: (() => {}) as unknown as JsonValue }
        }
      ]
    };

    const ctx = await builder.build({
      agent: {
        id: "agent-1",
        name: "A",
        role: "r",
        goal: "g",
        instructions: "i",
        tools: [],
        maxSteps: 1
      },
      task: { id: "task-1", input: "test" },
      state: {
        taskId: "task-1",
        agentId: "agent-1",
        runId: "run-1",
        tenantId: "tenant-1",
        principalId: "user-1",
        effectiveScopes: [],
        status: "running" as const,
        step: 0,
        messages: [],
        actions: [],
        observations: [],
        variables: {},
        failureCount: 0,
        toolCallCount: 0,
        schemaVersion: "2026-07-12.1" as const,
        createdAt: "2026-05-28T00:00:00.000Z",
        updatedAt: "2026-05-28T00:00:00.000Z",
        version: 1
      },
      host: hostWithAssets
    });

    expect(ctx.host.assets).toHaveLength(1);
    expect(ctx.host.assets![0]).toMatchObject({
      name: "schema.sql",
      type: "file",
      description: "Database schema"
    });
    // Non-JSON function value in metadata should be stripped by sanitizeJsonObject
    expect(ctx.host.assets![0]!.metadata).toEqual({ version: "1.0" });
  });
});

describe("memory governance helpers", () => {
  it("extracts attributable session memory only after safe completed tool turns", async () => {
    const extractor = new SessionMemoryExtractor({
      clock: { now: () => "2026-05-28T00:00:00.000Z" },
      idGenerator: { nextId: () => "memory-1" },
      minCompletedToolCalls: 1,
      summarize: async ({ state: inputState }) =>
        `Observed ${inputState.observations.length} completed tool observation.`
    });
    const action = toolAction("action-1");
    const extracted = await extractor.extract({
      agent,
      task,
      host,
      state: {
        ...state,
        actions: [action],
        observations: [
          {
            id: "observation-1",
            actionId: action.id,
            success: true,
            result: { ok: true },
            startedAt: "2026-05-28T00:00:00.000Z",
            completedAt: "2026-05-28T00:00:00.000Z"
          }
        ]
      },
      sourceEventIds: ["event-1"]
    });

    expect(extracted).toMatchObject({
      status: "extracted",
      item: {
        id: "memory-1",
        scope: "tenant-1/workspace-1/agent-1",
        kind: "summary",
        content: "Observed 1 completed tool observation.",
        sourceTaskId: "task-1",
        sourceObservationId: "observation-1",
        sourceEventIds: ["event-1"],
        writePolicy: "proposal_only",
        metadata: {
          channel: "session"
        }
      }
    });
  });

  it("skips session extraction when a tool call tail has no observation yet", async () => {
    const extractor = new SessionMemoryExtractor({
      clock: { now: () => "2026-05-28T00:00:00.000Z" },
      idGenerator: { nextId: () => "memory-1" },
      summarize: async () => "should not run"
    });

    await expect(
      extractor.extract({
        agent,
        task,
        host,
        state: {
          ...state,
          actions: [toolAction("action-1")]
        }
      })
    ).resolves.toEqual({
      status: "skipped",
      reason: "unsafe_tool_tail"
    });
  });

  it("compacts context with recursion and failure circuit guards", async () => {
    const compactor = new ContextCompactor({
      minMessages: 2,
      maxConsecutiveFailures: 2,
      summarize: async ({ state: inputState }) =>
        `Summary of ${inputState.messages.length} messages.`
    });
    const compacted = await compactor.compact({
      agent,
      task,
      host,
      state: {
        ...state,
        messages: [
          {
            id: "message-1",
            role: "user",
            content: "first",
            createdAt: "2026-05-28T00:00:00.000Z"
          },
          {
            id: "message-2",
            role: "assistant",
            content: "second",
            createdAt: "2026-05-28T00:00:00.000Z"
          }
        ],
        actions: [toolAction("action-1")]
      },
      sourceEventIds: ["event-1"]
    });

    expect(compacted).toMatchObject({
      status: "compacted",
      summary: "Summary of 2 messages.",
      boundary: {
        runId: "run-1",
        sourceEventIds: ["event-1"],
        sourceMessageIds: ["message-1", "message-2"],
        sourceActionIds: ["action-1"]
      }
    });
    await expect(
      compactor.compact({
        agent,
        task,
        host,
        state: {
          ...state,
          variables: { __compactionActive: true },
          messages: [
            {
              id: "message-1",
              role: "user",
              content: "first",
              createdAt: "2026-05-28T00:00:00.000Z"
            },
            {
              id: "message-2",
              role: "assistant",
              content: "second",
              createdAt: "2026-05-28T00:00:00.000Z"
            }
          ]
        }
      })
    ).resolves.toEqual({
      status: "skipped",
      reason: "compaction_already_active"
    });
    await expect(
      compactor.compact({
        agent,
        task,
        host,
        state: {
          ...state,
          variables: { __compactionFailures: 2 },
          messages: [
            {
              id: "message-1",
              role: "user",
              content: "first",
              createdAt: "2026-05-28T00:00:00.000Z"
            },
            {
              id: "message-2",
              role: "assistant",
              content: "second",
              createdAt: "2026-05-28T00:00:00.000Z"
            }
          ]
        }
      })
    ).resolves.toEqual({
      status: "skipped",
      reason: "compaction_circuit_open"
    });
  });

  it("skips extraction below threshold, trims summaries, and supports private scopes", async () => {
    const extractor = new SessionMemoryExtractor({
      clock: { now: () => "2026-05-28T00:00:00.000Z" },
      idGenerator: { nextId: () => "memory-1" },
      maxContentBytes: 4,
      summarize: async () => "abcdef"
    });

    await expect(
      extractor.extract({
        agent,
        task,
        host,
        state
      })
    ).resolves.toEqual({
      status: "skipped",
      reason: "below_threshold"
    });

    const action = toolAction("action-1");
    const extracted = await extractor.extract({
      agent: { ...agent, memoryScope: "custom-scope" },
      task,
      host: {
        ...host,
        workspaceId: undefined
      },
      state: {
        ...state,
        actions: [action],
        observations: [
          {
            id: "observation-1",
            actionId: action.id,
            success: true,
            startedAt: "2026-05-28T00:00:00.000Z",
            completedAt: "2026-05-28T00:00:00.000Z"
          }
        ]
      }
    });

    expect(extracted).toMatchObject({
      status: "extracted",
      item: {
        scope: "custom-scope",
        content: "abcd",
        visibility: "private"
      }
    });
  });

  it("skips empty session summaries and empty compaction summaries", async () => {
    const extractor = new SessionMemoryExtractor({
      summarize: async () => "   "
    });
    const action = toolAction("action-1");
    const extractInput = {
      agent,
      task,
      host,
      state: {
        ...state,
        actions: [action],
        observations: [
          {
            id: "observation-1",
            actionId: action.id,
            success: true,
            startedAt: "2026-05-28T00:00:00.000Z",
            completedAt: "2026-05-28T00:00:00.000Z"
          }
        ]
      }
    };

    await expect(extractor.extract(extractInput)).resolves.toEqual({
      status: "skipped",
      reason: "empty_summary"
    });

    await expect(
      new ContextCompactor({
        minMessages: 1,
        summarize: async () => " "
      }).compact({
        agent,
        task,
        host,
        state: {
          ...state,
          messages: [
            {
              id: "message-1",
              role: "user",
              content: "first",
              createdAt: "2026-05-28T00:00:00.000Z"
            }
          ]
        }
      })
    ).resolves.toEqual({
      status: "skipped",
      reason: "empty_summary"
    });
  });

  it("skips compaction below threshold and can trigger from action count", async () => {
    const compactor = new ContextCompactor({
      minMessages: 3,
      minActions: 2,
      maxSummaryBytes: 3,
      summarize: async () => "abcdef"
    });

    await expect(
      compactor.compact({
        agent,
        task,
        host,
        state
      })
    ).resolves.toEqual({
      status: "skipped",
      reason: "below_threshold"
    });

    await expect(
      compactor.compact({
        agent,
        task,
        host,
        state: {
          ...state,
          actions: [toolAction("action-1"), toolAction("action-2")],
          observations: [
            {
              id: "observation-1",
              actionId: "action-1",
              success: true,
              startedAt: "2026-05-28T00:00:00.000Z",
              completedAt: "2026-05-28T00:00:00.000Z"
            }
          ],
          variables: { __compactionFailures: "not-a-number" }
        }
      })
    ).resolves.toMatchObject({
      status: "compacted",
      summary: "abc",
      boundary: {
        sourceActionIds: ["action-1", "action-2"],
        sourceObservationIds: ["observation-1"]
      }
    });
  });
});

function toolAction(id: string): Action {
  return {
    id,
    type: "tool_call",
    toolName: "echo",
    arguments: { text: "hello" },
    createdAt: "2026-05-28T00:00:00.000Z"
  };
}
