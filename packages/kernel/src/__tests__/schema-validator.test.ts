import { afterEach, describe, expect, it } from "vitest";
import {
  BasicPolicy,
  InMemoryStateStore,
  ToolExecutor,
  ToolRegistry,
  createAgentEngine,
  createDefaultValidator,
  type Agent,
  type CompiledSchemaValidator,
  type HostContext,
  type JsonObject,
  type SchemaValidator,
  type Task,
  type ToolDefinition
} from "../index.js";

const NOW = "2026-05-28T00:00:00.000Z";

const host: HostContext = {
  tenantId: "tenant-1",
  principal: { id: "user-1", type: "user", tenantId: "tenant-1" },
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
  createdAt: NOW,
  updatedAt: NOW,
  version: 0
};

function echoTool(overrides: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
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
    execute: async (args) => ({ echoed: args.text as string }),
    ...overrides
  };
}

function toolCall(args: JsonObject) {
  return {
    id: "action-1",
    type: "tool_call" as const,
    toolName: "echo",
    arguments: args,
    createdAt: NOW
  };
}

/**
 * A tiny CSP-safe validator: walks the schema at runtime with NO `new Function`
 * (covers the object subset the test schemas use). Stands in for an injected
 * `@cfworker/json-schema`-backed validator.
 */
function cspSafeValidator(): SchemaValidator {
  return {
    compile(schema: JsonObject): CompiledSchemaValidator {
      return (data: unknown) => {
        const props = (schema.properties ?? {}) as Record<string, { type?: string }>;
        const required = (schema.required ?? []) as string[];
        if (schema.type === "object" && (typeof data !== "object" || data === null)) {
          return { valid: false, errors: "must be object" };
        }
        const obj = data as Record<string, unknown>;
        for (const key of required) {
          if (!(key in obj)) return { valid: false, errors: `missing ${key}` };
        }
        if (schema.additionalProperties === false) {
          for (const key of Object.keys(obj)) {
            if (!(key in props)) return { valid: false, errors: `unexpected ${key}` };
          }
        }
        for (const [key, spec] of Object.entries(props)) {
          if (key in obj && spec.type && typeof obj[key] !== spec.type) {
            return { valid: false, errors: `${key} must be ${spec.type}` };
          }
        }
        return { valid: true };
      };
    }
  };
}

describe("SchemaValidator seam", () => {
  it("uses an injected validator for input and output schemas", async () => {
    const calls: JsonObject[] = [];
    const validator: SchemaValidator = {
      compile(schema) {
        calls.push(schema);
        return () => ({ valid: true });
      }
    };
    const registry = new ToolRegistry();
    registry.register(echoTool({ outputSchema: { type: "object" } }));
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] }),
      validator
    });

    const obs = await executor.execute({ action: toolCall({ text: "hi" }), state, host });
    expect(obs.success).toBe(true);
    expect(calls).toHaveLength(2); // input + output schema compiled via the seam
  });

  it("surfaces injected-validator errors as failed observations", async () => {
    const validator: SchemaValidator = {
      compile: () => () => ({ valid: false, errors: "nope" })
    };
    const registry = new ToolRegistry();
    registry.register(echoTool());
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] }),
      validator
    });

    const obs = await executor.execute({ action: toolCall({ text: "hi" }), state, host });
    expect(obs.success).toBe(false);
    expect(obs.error).toBe("Schema validation failed: nope");
  });

  it("falls back to a generic message when the validator reports no errors text", async () => {
    const validator: SchemaValidator = { compile: () => () => ({ valid: false }) };
    const registry = new ToolRegistry();
    registry.register(echoTool({ outputSchema: { type: "object" } }));
    const executor = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] }),
      validator
    });
    const inputFail = await executor.execute({ action: toolCall({ text: "hi" }), state, host });
    expect(inputFail.error).toBe("Schema validation failed: invalid input");

    // input passes, output fails -> exercises the output fallback message
    let first = true;
    const outputOnly: SchemaValidator = {
      compile: () => () => {
        const ok = first;
        first = false;
        return ok ? { valid: true } : { valid: false };
      }
    };
    const executor2 = new ToolExecutor({
      registry,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] }),
      validator: outputOnly
    });
    const outputFail = await executor2.execute({ action: toolCall({ text: "hi" }), state, host });
    expect(outputFail.error).toBe("Output schema validation failed: invalid output");
  });

  it("createDefaultValidator is eval-free and reports errors text", () => {
    const RealFunction = globalThis.Function;
    globalThis.Function = new Proxy(RealFunction, {
      construct() {
        throw new EvalError("simulated MV3 CSP");
      }
    }) as FunctionConstructor;
    try {
      const compiled = createDefaultValidator().compile({
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false
      });
      // Compiles and validates without `new Function` (works under CSP).
      expect(compiled({ text: "ok" })).toEqual({ valid: true });
      const bad = compiled({});
      expect(bad.valid).toBe(false);
      expect(bad.errors).toBeTruthy();
    } finally {
      globalThis.Function = RealFunction;
    }
  });

  it("threads the validator through createAgentEngine end to end", async () => {
    const registry = new ToolRegistry();
    registry.register(echoTool());
    const engine = createAgentEngine({
      planner: {
        plan: (() => {
          let round = 0;
          return async () =>
            round++ === 0
              ? toolCall({ text: "hi" })
              : { id: "f", type: "final_answer", content: "done", createdAt: NOW };
        })()
      },
      policy: new BasicPolicy({ maxSteps: 5, allowedTools: ["echo"] }),
      stateStore: new InMemoryStateStore(),
      toolRegistry: registry,
      validator: cspSafeValidator()
    });
    const result = await engine.run({ agent: agent(), task: task(), host });
    expect(result.status).toBe("completed");
    expect(result.state.observations[0]?.success).toBe(true);
  });

  describe("under simulated MV3 CSP (new Function trapped)", () => {
    const RealFunction = globalThis.Function;
    afterEach(() => {
      globalThis.Function = RealFunction;
    });

    function trapNewFunction() {
      globalThis.Function = new Proxy(RealFunction, {
        construct() {
          throw new EvalError("Refused to evaluate a string as JavaScript (simulated MV3 CSP)");
        }
      }) as FunctionConstructor;
    }

    it("an injected CSP-safe validator runs a schema'd tool without new Function", async () => {
      const registry = new ToolRegistry();
      registry.register(echoTool());
      const executor = new ToolExecutor({
        registry,
        policy: new BasicPolicy({ maxSteps: 3, allowedTools: ["echo"] }),
        validator: cspSafeValidator()
      });

      trapNewFunction();
      const obs = await executor.execute({ action: toolCall({ text: "hi" }), state, host });
      expect(obs.success).toBe(true);
      expect(obs.result).toEqual({ echoed: "hi" });

      // And it still rejects invalid input, all without code generation.
      const bad = await executor.execute({ action: toolCall({ wrong: 1 }), state, host });
      expect(bad.success).toBe(false);
    });
  });
});

function agent(): Agent {
  return {
    id: "agent-1",
    name: "A",
    role: "r",
    goal: "g",
    instructions: "i",
    tools: ["echo"]
  };
}

function task(): Task {
  return { id: "task-1", input: "go" };
}
