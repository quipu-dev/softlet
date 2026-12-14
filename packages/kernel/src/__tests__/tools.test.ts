import { describe, expect, it } from "vitest";
import {
  BasicPolicy,
  ToolExecutor,
  ToolRegistry,
  ToolScheduler,
  type JsonObject,
  type PolicyManager,
  type ToolDefinition
} from "../index.js";

const host = {
  tenantId: "tenant-1",
  principal: { id: "user-1", type: "user" as const, tenantId: "tenant-1" },
  effectiveScopes: ["tool.read"],
  traceId: "trace-1"
};

const state = {
  taskId: "task-1",
  agentId: "agent-1",
  runId: "run-1",
  tenantId: "tenant-1",
  principalId: "user-1",
  effectiveScopes: ["tool.read"],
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
  version: 0
};

function echoTool(overrides: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: "echo",
    description: "Echo input text",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false
    },
    sideEffectLevel: "none",
    requiredScopes: [],
    execute: async (args) => ({ echoed: args.text as string }),
    ...overrides
  };
}

function toolCall(toolName: string, args: JsonObject = { text: "hello" }) {
  return {
    id: "action-1",
    type: "tool_call" as const,
    toolName,
    arguments: args,
    createdAt: "2026-05-28T00:00:00.000Z"
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("ToolExecutor", () => {
  it("executes a registered tool and returns an observation", async () => {
    const registry = new ToolRegistry();
    registry.register({
      name: "echo",
      description: "Echo input text",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false
      },
      sideEffectLevel: "none",
      requiredScopes: [],
      execute: async (args) => ({ echoed: args.text as string })
    });

    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] })
    });

    const observation = await executor.execute({
      action: {
        id: "action-1",
        type: "tool_call",
        toolName: "echo",
        arguments: { text: "hello" },
        createdAt: "2026-05-28T00:00:00.000Z"
      },
      state,
      host
    });

    expect(observation.success).toBe(true);
    expect(observation.result).toEqual({ echoed: "hello" });
  });

  it("converts schema failures into observations", async () => {
    const registry = new ToolRegistry();
    registry.register({
      name: "echo",
      description: "Echo input text",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false
      },
      sideEffectLevel: "none",
      requiredScopes: [],
      execute: async (args) => ({ echoed: args.text as string })
    });
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] })
    });

    const observation = await executor.execute({
      action: {
        id: "action-1",
        type: "tool_call",
        toolName: "echo",
        arguments: {},
        createdAt: "2026-05-28T00:00:00.000Z"
      },
      state,
      host
    });

    expect(observation.success).toBe(false);
    expect(observation.error).toContain("Schema validation failed");
  });

  it("does not execute tools when policy denies the action", async () => {
    let called = false;
    const registry = new ToolRegistry();
    registry.register({
      name: "echo",
      description: "Echo input text",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false
      },
      sideEffectLevel: "none",
      requiredScopes: [],
      execute: async (args) => {
        called = true;
        return { echoed: args.text as string };
      }
    });
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: [] })
    });

    const observation = await executor.execute({
      action: {
        id: "action-1",
        type: "tool_call",
        toolName: "echo",
        arguments: { text: "hello" },
        createdAt: "2026-05-28T00:00:00.000Z"
      },
      state,
      host
    });

    expect(observation.success).toBe(false);
    expect(observation.error).toContain("Policy denied");
    expect(called).toBe(false);
  });

  it("uses a prevalidated allow decision without validating policy again", async () => {
    let called = false;
    let validations = 0;
    const registry = new ToolRegistry();
    registry.register(
      echoTool({
        execute: async (args) => {
          called = true;
          return { echoed: args.text as string };
        }
      })
    );
    const policy: PolicyManager = {
      async validate() {
        validations += 1;
        return {
          decision: "deny",
          reason: "second_check",
          sources: ["test"],
          violations: ["second_check"]
        };
      }
    };
    const executor = new ToolExecutor({
      registry,
      policy
    });

    const observation = await executor.execute({
      action: toolCall("echo"),
      state,
      host,
      policyDecision: {
        decision: "allow",
        reason: "runtime_approved",
        sources: ["test"]
      }
    });

    expect(observation.success).toBe(true);
    expect(observation.result).toEqual({ echoed: "hello" });
    expect(called).toBe(true);
    expect(validations).toBe(0);
  });

  it("does not execute tools when host lacks required scopes", async () => {
    let called = false;
    const registry = new ToolRegistry();
    registry.register(
      echoTool({
        requiredScopes: ["tool.write"],
        execute: async (args) => {
          called = true;
          return { echoed: args.text as string };
        }
      })
    );
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] })
    });

    const observation = await executor.execute({
      action: toolCall("echo"),
      state,
      host
    });

    expect(observation.success).toBe(false);
    expect(observation.error).toContain("tool.write");
    expect(called).toBe(false);
  });

  it("converts output schema failures into failed observations", async () => {
    const registry = new ToolRegistry();
    registry.register(
      echoTool({
        outputSchema: {
          type: "object",
          properties: { echoed: { type: "string" } },
          required: ["echoed"],
          additionalProperties: false
        },
        execute: async () => ({ echoed: 123 })
      })
    );
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] })
    });

    const observation = await executor.execute({
      action: toolCall("echo"),
      state,
      host
    });

    expect(observation.success).toBe(false);
    expect(observation.error).toContain("Output schema validation failed");
  });

  it("accepts valid output schema results", async () => {
    const registry = new ToolRegistry();
    registry.register(
      echoTool({
        outputSchema: {
          type: "object",
          properties: { echoed: { type: "string" } },
          required: ["echoed"],
          additionalProperties: false
        }
      })
    );
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] })
    });

    const observation = await executor.execute({
      action: toolCall("echo"),
      state,
      host
    });

    expect(observation.success).toBe(true);
    expect(observation.result).toEqual({ echoed: "hello" });
  });

  it("converts undefined tool results into failed observations", async () => {
    const registry = new ToolRegistry();
    registry.register(
      echoTool({
        execute: async () => undefined as unknown as string
      })
    );
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] })
    });

    const observation = await executor.execute({
      action: toolCall("echo"),
      state,
      host
    });

    expect(observation.success).toBe(false);
    expect(observation.error).toContain("Tool result is not JSON-serializable");
  });

  it("accepts JSON null and array tool results", async () => {
    const registry = new ToolRegistry();
    registry.register(
      echoTool({
        execute: async () => ["ok", { nested: true }, null]
      })
    );
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] })
    });

    const observation = await executor.execute({
      action: toolCall("echo"),
      state,
      host
    });

    expect(observation.success).toBe(true);
    expect(observation.result).toEqual(["ok", { nested: true }, null]);
  });

  it("rejects non-plain object results as non-JSON", async () => {
    const registry = new ToolRegistry();
    registry.register(
      echoTool({
        execute: async () => new Date("2026-05-28T00:00:00.000Z") as never
      })
    );
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] })
    });

    const observation = await executor.execute({
      action: toolCall("echo"),
      state,
      host
    });

    expect(observation.success).toBe(false);
    expect(observation.error).toContain("Tool result is not JSON-serializable");
  });

  it("returns a failed observation when the tool is unknown", async () => {
    const executor = new ToolExecutor({
      registry: new ToolRegistry(),
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["missing"] })
    });

    const observation = await executor.execute({
      action: toolCall("missing"),
      state,
      host
    });

    expect(observation.success).toBe(false);
    expect(observation.error).toContain("Tool not found");
    expect(observation.errorCode).toBe("tool_not_found");
  });

  it("gets registered tools and describes sanitized tool metadata", () => {
    const registry = new ToolRegistry();
    const tool = echoTool({
      outputSchema: {
        type: "object",
        properties: { echoed: { type: "string" } },
        required: ["echoed"],
        additionalProperties: false
      },
      timeoutMs: 1000,
      concurrencySafe: true,
      idempotent: true
    });

    registry.register(tool);

    expect(registry.get("echo")).toBe(tool);
    expect(registry.describe()).toEqual([
      {
        name: "echo",
        description: "Echo input text",
        inputSchema: tool.inputSchema,
        sideEffectLevel: "none",
        requiredScopes: []
      }
    ]);
    expect(registry.describe()[0]).not.toHaveProperty("execute");
    expect(registry.describe()[0]).not.toHaveProperty("outputSchema");
    expect(registry.describe()[0]).not.toHaveProperty("timeoutMs");
  });

  it("clones input schemas in tool descriptions", () => {
    const registry = new ToolRegistry();
    registry.register(echoTool());

    const firstDescription = registry.describe()[0]!;
    (firstDescription.inputSchema.properties as Record<string, unknown>).text = {
      type: "number"
    };
    firstDescription.inputSchema.additionalProperties = true;
    firstDescription.requiredScopes.push("mutated");

    const secondDescription = registry.describe()[0]!;
    expect(secondDescription.inputSchema).toEqual(echoTool().inputSchema);
    expect(secondDescription.requiredScopes).toEqual([]);
  });

  it("does not let described schemas mutate tool execution validation", async () => {
    const registry = new ToolRegistry();
    registry.register(echoTool());
    const description = registry.describe()[0]!;
    (description.inputSchema.properties as Record<string, unknown>).text = {
      type: "number"
    };

    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] })
    });

    const observation = await executor.execute({
      action: toolCall("echo", { text: "hello" }),
      state,
      host
    });

    expect(observation.success).toBe(true);
    expect(observation.result).toEqual({ echoed: "hello" });
  });

  it("converts tool handler exceptions into failed observations", async () => {
    const registry = new ToolRegistry();
    registry.register(
      echoTool({
        execute: async () => {
          throw new Error("handler exploded");
        }
      })
    );
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] })
    });

    const observation = await executor.execute({
      action: toolCall("echo"),
      state,
      host
    });

    expect(observation.success).toBe(false);
    expect(observation.error).toContain("handler exploded");
  });

  it("converts non-error handler throws into failed observations", async () => {
    const registry = new ToolRegistry();
    registry.register(
      echoTool({
        execute: async () => {
          throw "string failure";
        }
      })
    );
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] })
    });

    const observation = await executor.execute({
      action: toolCall("echo"),
      state,
      host
    });

    expect(observation.success).toBe(false);
    expect(observation.error).toBe("string failure");
  });

  it("uses injected clock and id generator for observation fields", async () => {
    const registry = new ToolRegistry();
    registry.register(echoTool());
    const times = ["2026-05-28T00:00:01.000Z", "2026-05-28T00:00:01.125Z"];
    let timeIndex = 0;
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] }),
      clock: {
        now: () => times[timeIndex++] as string
      },
      idGenerator: {
        nextId: () => "observation-test-id"
      }
    });

    const observation = await executor.execute({
      action: toolCall("echo"),
      state,
      host
    });

    expect(observation.id).toBe("observation-test-id");
    expect(observation.startedAt).toBe("2026-05-28T00:00:01.000Z");
    expect(observation.completedAt).toBe("2026-05-28T00:00:01.125Z");
    expect(observation.latencyMs).toBe(125);
  });

  it("bounds negative observation latency to zero", async () => {
    const registry = new ToolRegistry();
    registry.register(echoTool());
    const times = ["2026-05-28T00:00:01.000Z", "2026-05-28T00:00:00.500Z"];
    let timeIndex = 0;
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] }),
      clock: {
        now: () => times[timeIndex++] as string
      }
    });

    const observation = await executor.execute({
      action: toolCall("echo"),
      state,
      host
    });

    expect(observation.latencyMs).toBe(0);
  });

  it("omits non-finite observation latency", async () => {
    const registry = new ToolRegistry();
    registry.register(echoTool());
    const times = ["not-a-date", "2026-05-28T00:00:00.500Z"];
    let timeIndex = 0;
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] }),
      clock: {
        now: () => times[timeIndex++] as string
      }
    });

    const observation = await executor.execute({
      action: toolCall("echo"),
      state,
      host
    });

    expect(observation.latencyMs).toBeUndefined();
    expect(observation.startedAt).toBe("not-a-date");
  });

  it("propagates runtime abort signals into tool context", async () => {
    const hostAbortController = new AbortController();
    const runtimeAbortController = new AbortController();
    const hostWithAbortSignal = {
      ...host,
      abortSignal: hostAbortController.signal
    };
    let capturedSignal: AbortSignal | undefined;
    const registry = new ToolRegistry();
    registry.register(
      echoTool({
        execute: async (_args, context) => {
          capturedSignal = context.abortSignal;
          return { ok: true };
        }
      })
    );
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] })
    });

    const observation = await executor.execute({
      action: toolCall("echo"),
      state,
      host: hostWithAbortSignal,
      runtime: { abortSignal: runtimeAbortController.signal }
    });

    expect(observation.success).toBe(true);
    expect(capturedSignal).toBe(runtimeAbortController.signal);
    expect(capturedSignal).not.toBe(hostAbortController.signal);
  });

  it("times out slow tools and aborts the tool context signal", async () => {
    let sawAbort = false;
    const registry = new ToolRegistry();
    registry.register(
      echoTool({
        timeoutMs: 1,
        execute: async (_args, context) => {
          context.abortSignal?.addEventListener("abort", () => {
            sawAbort = true;
          });
          await delay(20);
          return { late: true };
        }
      })
    );
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] })
    });

    const observation = await executor.execute({
      action: toolCall("echo"),
      state,
      host
    });
    await delay(5);

    expect(observation.success).toBe(false);
    expect(observation.error).toContain("Tool timed out after 1ms");
    expect(sawAbort).toBe(true);
  });

  it("passes idempotency keys and tool definitions into tool context", async () => {
    let capturedIdempotencyKey: string | undefined;
    let capturedToolName: string | undefined;
    const registry = new ToolRegistry();
    registry.register(
      echoTool({
        idempotent: true,
        execute: async (_args, context) => {
          capturedIdempotencyKey = context.idempotencyKey;
          capturedToolName = context.tool.name;
          return { ok: true };
        }
      })
    );
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] })
    });

    const observation = await executor.execute({
      action: {
        ...toolCall("echo"),
        idempotencyKey: "idem-1"
      },
      state,
      host
    });

    expect(observation.success).toBe(true);
    expect(capturedIdempotencyKey).toBe("idem-1");
    expect(capturedToolName).toBe("echo");
  });

  it("schedules safe tools concurrently, unsafe tools serially, and preserves observation order", async () => {
    const registry = new ToolRegistry();
    let activeSafeTools = 0;
    let maxActiveSafeTools = 0;
    const starts: string[] = [];
    for (const name of ["safe_a", "safe_b"]) {
      registry.register({
        ...echoTool({
          name,
          sideEffectLevel: "read",
          concurrencySafe: true,
          execute: async () => {
            starts.push(name);
            activeSafeTools += 1;
            maxActiveSafeTools = Math.max(maxActiveSafeTools, activeSafeTools);
            await delay(10);
            activeSafeTools -= 1;
            return { name };
          }
        })
      });
    }
    registry.register(
      echoTool({
        name: "unsafe_write",
        sideEffectLevel: "write",
        concurrencySafe: false,
        execute: async () => {
          starts.push("unsafe_write");
          return { name: "unsafe_write" };
        }
      })
    );
    const scheduler = new ToolScheduler({
      registry,
      policy: new BasicPolicy({
        maxSteps: 3,
        allowedTools: ["safe_a", "safe_b", "unsafe_write"]
      })
    });

    const observations = await scheduler.execute([
      { action: toolCall("safe_a"), state, host },
      { action: toolCall("safe_b"), state, host },
      { action: toolCall("unsafe_write"), state, host }
    ]);

    expect(observations.map((item) => item.actionId)).toEqual(["action-1", "action-1", "action-1"]);
    expect(observations.map((item) => item.result)).toEqual([
      { name: "safe_a" },
      { name: "safe_b" },
      { name: "unsafe_write" }
    ]);
    expect(maxActiveSafeTools).toBe(2);
    expect(starts.at(-1)).toBe("unsafe_write");
  });

  it("does not execute tools when policy stops execution", async () => {
    let called = false;
    const registry = new ToolRegistry();
    registry.register(
      echoTool({
        execute: async () => {
          called = true;
          return { ok: true };
        }
      })
    );
    const policy: PolicyManager = {
      validate: async () => ({
        decision: "stop",
        reason: "step_budget_exhausted",
        sources: ["test"]
      })
    };
    const executor = new ToolExecutor({ registry, policy });

    const observation = await executor.execute({
      action: toolCall("echo"),
      state,
      host
    });

    expect(observation.success).toBe(false);
    expect(observation.error).toContain("Policy denied");
    expect(observation.error).toContain("step_budget_exhausted");
    expect(called).toBe(false);
  });

  it("runs staged cleanup, semantic validation, hooks, progress, and result truncation", async () => {
    const stages: string[] = [];
    const registry = new ToolRegistry();
    registry.register({
      name: "stage_tool",
      description: "Stage tool",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false
      },
      sideEffectLevel: "none",
      requiredScopes: [],
      concurrencySafe: true,
      maxResultBytes: 20,
      sanitizeInput: (args) => {
        stages.push("sanitize");
        return { text: typeof args.text === "string" ? args.text : "" };
      },
      validateInput: (args) => {
        stages.push("semantic_validate");
        return args.text === "blocked" ? "blocked_text" : undefined;
      },
      beforeExecute: async () => {
        stages.push("before");
      },
      afterExecute: async () => {
        stages.push("after");
      },
      onError: async () => {
        stages.push("failure");
      },
      execute: async (_args, context) => {
        stages.push("execute");
        context.reportProgress?.({ phase: "halfway" });
        return { long: "abcdefghijklmnopqrstuvwxyz" };
      }
    });
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["stage_tool"] })
    });

    const observation = await executor.execute({
      action: toolCall("stage_tool", { text: "ok", extra: "removed" }),
      state,
      host
    });

    expect(observation.success).toBe(true);
    expect(stages).toEqual(["sanitize", "semantic_validate", "before", "execute", "after"]);
    expect(observation.result).toEqual({
      truncated: true,
      preview: '{"long":"abcdefghijk'
    });
    expect(observation.metadata).toMatchObject({
      progressEvents: [{ phase: "halfway" }],
      resultTruncated: true,
      artifactSpillover: {
        kind: "tool_result",
        originalBytes: 37,
        limitBytes: 20
      }
    });
  });

  it("returns semantic validation failures as observations and runs failure hooks", async () => {
    const stages: string[] = [];
    const registry = new ToolRegistry();
    registry.register({
      name: "semantic_tool",
      description: "Semantic tool",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false
      },
      sideEffectLevel: "none",
      requiredScopes: [],
      validateInput: () => {
        stages.push("semantic_validate");
        return "semantic_denied";
      },
      onError: async () => {
        stages.push("failure");
      },
      execute: async () => {
        stages.push("execute");
        return { ok: true };
      }
    });
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["semantic_tool"] })
    });

    const observation = await executor.execute({
      action: toolCall("semantic_tool", { text: "blocked" }),
      state,
      host
    });

    expect(observation).toMatchObject({
      success: false,
      error: "Semantic validation failed: semantic_denied"
    });
    expect(stages).toEqual(["semantic_validate", "failure"]);
  });

  it("turns a throwing semantic validator into a failed observation", async () => {
    let executed = false;
    const registry = new ToolRegistry();
    registry.register({
      name: "throwing_validator",
      description: "Throwing validator",
      inputSchema: { type: "object" },
      sideEffectLevel: "none",
      requiredScopes: [],
      validateInput: () => {
        throw new Error("validator exploded");
      },
      execute: async () => {
        executed = true;
        return { ok: true };
      }
    });
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["throwing_validator"] })
    });
    const observation = await executor.execute({
      action: toolCall("throwing_validator", {}),
      state,
      host
    });
    expect(observation).toMatchObject({
      success: false,
      error: "Semantic validation failed: validator exploded",
      errorCode: "semantic_validation_failed"
    });
    expect(executed).toBe(false);
  });

  it("handles sanitization and hook failures as observations without masking originals", async () => {
    const registry = new ToolRegistry();
    registry.register({
      name: "sanitize_fail",
      description: "Sanitize fail",
      inputSchema: { type: "object" },
      sideEffectLevel: "none",
      requiredScopes: [],
      sanitizeInput: () => {
        throw "bad sanitize";
      },
      onError: () => {
        throw new Error("hook failed");
      },
      execute: async () => ({ ok: true })
    });
    registry.register({
      name: "after_fail",
      description: "After fail",
      inputSchema: { type: "object" },
      sideEffectLevel: "none",
      requiredScopes: [],
      maxResultBytes: 1000,
      afterExecute: () => {
        throw new Error("after failed");
      },
      execute: async () => ({ ok: true })
    });
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({
        maxSteps: 3,
        allowedTools: ["sanitize_fail", "after_fail"]
      })
    });

    await expect(
      executor.execute({ action: toolCall("sanitize_fail", {}), state, host })
    ).resolves.toMatchObject({
      success: false,
      error: "Input sanitization failed: bad sanitize"
    });
    await expect(
      executor.execute({ action: toolCall("after_fail", {}), state, host })
    ).resolves.toMatchObject({
      success: false,
      error: "after failed"
    });
  });
});
