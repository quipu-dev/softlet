import { Validator } from "@cfworker/json-schema";

import type {
  AgentState,
  HostContext,
  JsonObject,
  JsonValue,
  Observation,
  PolicyDecision,
  RuntimeControl,
  ToolCallAction,
  ToolDescription,
  ToolFailureCode
} from "./contracts.js";
import type { Clock, IdGenerator } from "./ids.js";
import { createDefaultClock, createRandomIdGenerator } from "./ids.js";
import type { PolicyManager } from "./policy.js";
import { cloneJsonObject, cloneJsonValue, isPlainObject } from "./internal-utils.js";

export type ToolSideEffectLevel = "none" | "read" | "write" | "destructive";

export type ToolContext = {
  host: HostContext;
  state: AgentState;
  abortSignal?: AbortSignal;
  idempotencyKey?: string;
  tool: ToolDescription;
  reportProgress?: (event: JsonObject) => void;
};

export type ToolDefinition = {
  name: string;
  description: string;
  inputSchema: JsonObject;
  outputSchema?: JsonObject;
  sideEffectLevel: ToolSideEffectLevel;
  requiredScopes: string[];
  timeoutMs?: number;
  concurrencySafe?: boolean;
  idempotent?: boolean;
  maxResultBytes?: number;
  sanitizeInput?: (args: JsonObject, context: ToolContext) => JsonObject | Promise<JsonObject>;
  validateInput?: (
    args: JsonObject,
    context: ToolContext
  ) => string | undefined | Promise<string | undefined>;
  beforeExecute?: (args: JsonObject, context: ToolContext) => void | Promise<void>;
  afterExecute?: (
    args: JsonObject,
    result: JsonValue,
    context: ToolContext
  ) => void | Promise<void>;
  onError?: (error: Error, args: JsonObject, context: ToolContext) => void | Promise<void>;
  execute: (args: JsonObject, context: ToolContext) => JsonValue | Promise<JsonValue>;
};

export class ToolRegistry {
  readonly #tools = new Map<string, ToolDefinition>();

  register(tool: ToolDefinition): void {
    this.#tools.set(tool.name, tool);
  }

  get(name: string): ToolDefinition | undefined {
    return this.#tools.get(name);
  }

  describe(names?: string[]): ToolDescription[] {
    const tools = names
      ? names.flatMap((name) => {
          const tool = this.#tools.get(name);
          return tool ? [tool] : [];
        })
      : [...this.#tools.values()];

    return tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: cloneJsonObject(tool.inputSchema),
      sideEffectLevel: tool.sideEffectLevel,
      requiredScopes: [...tool.requiredScopes]
    }));
  }
}

export type ToolExecutorInput = {
  action: ToolCallAction;
  state: AgentState;
  host: HostContext;
  runtime?: RuntimeControl;
  policyDecision?: PolicyDecision;
  /**
   * Called as the tool reports progress, in addition to the buffer that ends
   * up on the observation. A host uses this to stream long-running output
   * instead of waiting for the whole result.
   */
  onProgress?: (event: JsonObject) => void;
};

/** Result of validating data against a schema. */
export type SchemaValidationResult = { valid: boolean; errors?: string };

/** A schema compiled to a reusable data validator. */
export type CompiledSchemaValidator = (data: unknown) => SchemaValidationResult;

/**
 * Pluggable JSON-Schema validator seam. The kernel is runtime-agnostic, so the
 * default ({@link createDefaultValidator}) is eval-free and runs everywhere —
 * Node, browsers, MV3 service workers, and edge workers — under strict CSP. Hosts
 * that want ajv's compiled speed / custom keywords inject their own validator.
 */
export type SchemaValidator = {
  compile(schema: JsonObject): CompiledSchemaValidator;
};

/**
 * Default validator, backed by `@cfworker/json-schema`: spec-compliant
 * (Draft 2020-12), eval-free (no `new Function`), and zero-dependency, so tool
 * schema validation works under strict CSP without any host configuration.
 */
export function createDefaultValidator(): SchemaValidator {
  return {
    compile(schema: JsonObject): CompiledSchemaValidator {
      const validator = new Validator(schema as ConstructorParameters<typeof Validator>[0]);
      return (data: unknown): SchemaValidationResult => {
        const result = validator.validate(data as never);
        if (result.valid) {
          return { valid: true };
        }
        return { valid: false, errors: result.errors.map((e) => e.error).join("; ") };
      };
    }
  };
}

export type ToolExecutorOptions = {
  registry: ToolRegistry;
  policy: PolicyManager;
  clock?: Clock;
  idGenerator?: IdGenerator;
  /** Custom / alternative schema validator. Defaults to {@link createDefaultValidator}. */
  validator?: SchemaValidator;
};

export class ToolExecutor {
  readonly #registry: ToolRegistry;
  readonly #policy: PolicyManager;
  readonly #clock: Clock;
  readonly #idGenerator: IdGenerator;
  readonly #validator: SchemaValidator;
  // Compiling a JSON schema is expensive; tool input/output schemas are stable
  // objects, so cache the compiled validator per schema object. Keyed weakly so
  // unregistered tools' validators are reclaimed.
  readonly #validators = new WeakMap<object, CompiledSchemaValidator>();

  constructor(options: ToolExecutorOptions) {
    this.#registry = options.registry;
    this.#policy = options.policy;
    this.#clock = options.clock ?? createDefaultClock();
    this.#idGenerator = options.idGenerator ?? createRandomIdGenerator("observation");
    this.#validator = options.validator ?? createDefaultValidator();
  }

  #compile(schema: JsonObject): CompiledSchemaValidator {
    const cached = this.#validators.get(schema);
    if (cached !== undefined) {
      return cached;
    }

    const compiled = this.#validator.compile(schema);
    this.#validators.set(schema, compiled);
    return compiled;
  }

  async execute(input: ToolExecutorInput): Promise<Observation> {
    const startedAt = this.#clock.now();
    const tool = this.#registry.get(input.action.toolName);
    const progressEvents: JsonObject[] = [];

    if (!tool) {
      return this.#failedObservation(
        input.action,
        startedAt,
        `Tool not found: ${input.action.toolName}`,
        "tool_not_found"
      );
    }

    const baseContext = this.#toolContext(tool, input, progressEvents);

    const policyDecision =
      input.policyDecision ??
      (await this.#policy.validate({
        action: input.action,
        state: input.state
      }));

    if (policyDecision.decision !== "allow") {
      return this.#failedObservation(
        input.action,
        startedAt,
        `Policy denied: ${policyDecision.reason}`,
        "policy_denied"
      );
    }

    let args = input.action.arguments;
    try {
      if (tool.sanitizeInput !== undefined) {
        args = await tool.sanitizeInput(args, baseContext);
      }
    } catch (error) {
      const normalized = toError(error);
      await this.#runErrorHook(tool, normalized, args, baseContext);
      return this.#failedObservation(
        input.action,
        startedAt,
        `Input sanitization failed: ${normalized.message}`,
        "sanitize_failed",
        progressEvents
      );
    }

    let inputResult: ReturnType<CompiledSchemaValidator>;
    try {
      inputResult = this.#compile(tool.inputSchema)(args);
    } catch (error) {
      const normalized = toError(error);
      await this.#runErrorHook(tool, normalized, args, baseContext);
      return this.#failedObservation(
        input.action,
        startedAt,
        `Schema validation failed: ${normalized.message}`,
        "schema_validation_failed",
        progressEvents
      );
    }
    if (!inputResult.valid) {
      return this.#failedObservation(
        input.action,
        startedAt,
        `Schema validation failed: ${inputResult.errors ?? "invalid input"}`,
        "schema_validation_failed",
        progressEvents
      );
    }

    if (tool.validateInput !== undefined) {
      let validationError: string | undefined;
      try {
        validationError = await tool.validateInput(args, baseContext);
      } catch (error) {
        const normalized = toError(error);
        await this.#runErrorHook(tool, normalized, args, baseContext);
        return this.#failedObservation(
          input.action,
          startedAt,
          `Semantic validation failed: ${normalized.message}`,
          "semantic_validation_failed",
          progressEvents
        );
      }
      if (validationError !== undefined) {
        const error = new Error(`Semantic validation failed: ${validationError}`);
        await this.#runErrorHook(tool, error, args, baseContext);
        return this.#failedObservation(
          input.action,
          startedAt,
          error.message,
          "semantic_validation_failed",
          progressEvents
        );
      }
    }

    const missingScopes = missingRequiredScopes(tool, input.host);
    if (missingScopes.length > 0) {
      return this.#failedObservation(
        input.action,
        startedAt,
        `Missing required tool scopes: ${missingScopes.join(", ")}`,
        "missing_scopes",
        progressEvents
      );
    }

    try {
      await tool.beforeExecute?.(args, baseContext);
      const result = await this.#callTool(tool, input, args, progressEvents);

      if (!isJsonValue(result)) {
        return this.#failedObservation(
          input.action,
          startedAt,
          "Tool result is not JSON-serializable",
          "non_serializable_result",
          progressEvents
        );
      }

      if (tool.outputSchema) {
        const outputResult = this.#compile(tool.outputSchema)(result);
        if (!outputResult.valid) {
          return this.#failedObservation(
            input.action,
            startedAt,
            `Output schema validation failed: ${outputResult.errors ?? "invalid output"}`,
            "output_schema_failed",
            progressEvents
          );
        }
      }

      await tool.afterExecute?.(args, result, baseContext);
      const mapped = mapResult(result, tool.maxResultBytes);

      return this.#observation(
        input.action,
        startedAt,
        {
          success: true,
          result: mapped.result
        },
        mergeMetadata(mapped.metadata, progressEvents)
      );
    } catch (error) {
      const normalized = toError(error);
      await this.#runErrorHook(tool, normalized, args, baseContext);
      return this.#failedObservation(
        input.action,
        startedAt,
        normalized.message,
        "handler_error",
        progressEvents
      );
    }
  }

  async #callTool(
    tool: ToolDefinition,
    input: ToolExecutorInput,
    args: JsonObject,
    progressEvents: JsonObject[]
  ): Promise<JsonValue> {
    if (tool.timeoutMs === undefined) {
      const runtimeSignal = input.runtime?.abortSignal;
      if (runtimeSignal === undefined) {
        return tool.execute(args, {
          ...this.#toolContext(tool, input, progressEvents),
          abortSignal: undefined
        });
      }
      if (runtimeSignal.aborted) throw new Error("aborted");
      return await new Promise<JsonValue>((resolve, reject) => {
        const onAbort = (): void => reject(new Error("aborted"));
        runtimeSignal.addEventListener("abort", onAbort, { once: true });
        Promise.resolve()
          .then(() =>
            tool.execute(args, {
              ...this.#toolContext(tool, input, progressEvents),
              abortSignal: runtimeSignal
            })
          )
          .then(resolve, reject)
          .finally(() => runtimeSignal.removeEventListener("abort", onAbort));
      });
    }

    const timeoutMs = Math.max(0, Math.floor(tool.timeoutMs));
    const abortController = new AbortController();
    const runtimeSignal = input.runtime?.abortSignal;
    if (runtimeSignal?.aborted) throw new Error("aborted");

    let timeout: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let onAbort: (() => void) | undefined;
    const toolPromise = Promise.resolve().then(() =>
      tool.execute(args, {
        ...this.#toolContext(tool, input, progressEvents),
        abortSignal: abortController.signal
      })
    );
    const timeoutPromise = new Promise<JsonValue>((_resolve, reject) => {
      timeout = setTimeout(() => {
        timedOut = true;
        abortController.abort();
        reject(new Error(`Tool timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    const abortPromise = new Promise<JsonValue>((_resolve, reject) => {
      if (runtimeSignal === undefined) return;
      onAbort = () => {
        abortController.abort(runtimeSignal.reason);
        reject(new Error("aborted"));
      };
      runtimeSignal.addEventListener("abort", onAbort, { once: true });
    });

    try {
      return await Promise.race([toolPromise, timeoutPromise, abortPromise]);
    } finally {
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }
      if (runtimeSignal !== undefined && onAbort !== undefined) {
        runtimeSignal.removeEventListener("abort", onAbort);
      }
      void toolPromise.catch(() => undefined);
    }
  }

  #failedObservation(
    action: ToolCallAction,
    startedAt: string,
    error: string,
    errorCode: ToolFailureCode,
    progressEvents: JsonObject[] = []
  ): Observation {
    return this.#observation(
      action,
      startedAt,
      {
        success: false,
        error,
        errorCode
      },
      mergeMetadata(undefined, progressEvents)
    );
  }

  #observation(
    action: ToolCallAction,
    startedAt: string,
    outcome: Pick<Observation, "success" | "result" | "error" | "errorCode">,
    metadata?: JsonObject
  ): Observation {
    const completedAt = this.#clock.now();
    const latencyMs = Date.parse(completedAt) - Date.parse(startedAt);

    return {
      id: this.#idGenerator.nextId(),
      actionId: action.id,
      ...outcome,
      latencyMs: Number.isFinite(latencyMs) ? Math.max(0, latencyMs) : undefined,
      startedAt,
      completedAt,
      ...(metadata === undefined ? {} : { metadata })
    };
  }

  #toolContext(
    tool: ToolDefinition,
    input: ToolExecutorInput,
    progressEvents: JsonObject[]
  ): ToolContext {
    return {
      host: input.host,
      state: input.state,
      idempotencyKey: input.action.idempotencyKey,
      tool: describeTool(tool),
      reportProgress: (event) => {
        const cloned = cloneJsonObject(event);
        progressEvents.push(cloned);
        input.onProgress?.(cloned);
      }
    };
  }

  async #runErrorHook(
    tool: ToolDefinition,
    error: Error,
    args: JsonObject,
    context: ToolContext
  ): Promise<void> {
    try {
      await tool.onError?.(error, args, context);
    } catch {
      // Tool failure hooks are diagnostic; the original observation remains authoritative.
    }
  }
}

export type ToolSchedulerOptions = ToolExecutorOptions;

export class ToolScheduler {
  readonly #registry: ToolRegistry;
  readonly #executor: ToolExecutor;

  constructor(options: ToolSchedulerOptions) {
    this.#registry = options.registry;
    this.#executor = new ToolExecutor(options);
  }

  async execute(inputs: ToolExecutorInput[]): Promise<Observation[]> {
    const observations: Array<Observation | undefined> = new Array(inputs.length);
    const safeBatch: Array<{ input: ToolExecutorInput; index: number }> = [];

    const flushSafeBatch = async () => {
      if (safeBatch.length === 0) {
        return;
      }

      const current = safeBatch.splice(0, safeBatch.length);
      const results = await Promise.all(current.map(({ input }) => this.#executor.execute(input)));
      results.forEach((observation, index) => {
        observations[current[index]!.index] = observation;
      });
    };

    for (const [index, input] of inputs.entries()) {
      const tool = this.#registry.get(input.action.toolName);
      if (isConcurrentSafe(tool)) {
        safeBatch.push({ input, index });
        continue;
      }

      await flushSafeBatch();
      observations[index] = await this.#executor.execute(input);
    }

    await flushSafeBatch();

    return observations.map((observation) => {
      if (observation === undefined) {
        throw new Error("tool_scheduler_missing_observation");
      }

      return observation;
    });
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function missingRequiredScopes(tool: ToolDefinition, host: HostContext): string[] {
  const effectiveScopes = new Set(host.effectiveScopes);

  return tool.requiredScopes.filter((scope) => !effectiveScopes.has(scope));
}

function describeTool(tool: ToolDefinition): ToolDescription {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: cloneJsonObject(tool.inputSchema),
    sideEffectLevel: tool.sideEffectLevel,
    requiredScopes: [...tool.requiredScopes]
  };
}

function isConcurrentSafe(tool: ToolDefinition | undefined): boolean {
  return (
    tool !== undefined &&
    tool.concurrencySafe === true &&
    (tool.sideEffectLevel === "none" || tool.sideEffectLevel === "read")
  );
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null) {
    return true;
  }

  switch (typeof value) {
    case "string":
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(value);
    case "object":
      if (Array.isArray(value)) {
        return value.every(isJsonValue);
      }

      if (!isPlainObject(value)) {
        return false;
      }

      return Object.values(value).every(isJsonValue);
    default:
      return false;
  }
}

function mergeMetadata(
  metadata: JsonObject | undefined,
  progressEvents: JsonObject[]
): JsonObject | undefined {
  if (metadata === undefined && progressEvents.length === 0) {
    return undefined;
  }

  return {
    ...(metadata ?? {}),
    ...(progressEvents.length === 0 ? {} : { progressEvents: progressEvents.map(cloneJsonObject) })
  };
}

function mapResult(
  result: JsonValue,
  maxResultBytes: number | undefined
): { result: JsonValue; metadata?: JsonObject } {
  if (maxResultBytes === undefined) {
    return { result };
  }

  const limitBytes = Math.max(0, Math.floor(maxResultBytes));
  const serialized = JSON.stringify(result);
  const originalBytes = new TextEncoder().encode(serialized).byteLength;
  if (originalBytes <= limitBytes) {
    return { result };
  }

  return {
    result: {
      truncated: true,
      preview: trimByBytes(serialized, limitBytes)
    },
    metadata: {
      resultTruncated: true,
      artifactSpillover: {
        kind: "tool_result",
        originalBytes,
        limitBytes
      }
    }
  };
}

function trimByBytes(value: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const bytes = encoder.encode(value);
  return decoder.decode(bytes.slice(0, maxBytes));
}
