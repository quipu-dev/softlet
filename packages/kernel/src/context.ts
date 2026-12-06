import type {
  Agent,
  AgentContext,
  AgentContextState,
  AgentState,
  Action,
  CapabilityDescriptor,
  HostContext,
  JsonObject,
  JsonValue,
  MemoryItem,
  Message,
  Observation,
  Task
} from "./contracts.js";
import type { CapabilityDenial, CapabilityRegistry } from "./capabilities.js";
import { deriveGoals } from "./goals.js";
import { NoopMemory, type MemoryManager } from "./memory.js";
import type { PolicyManager } from "./policy.js";
import { ToolRegistry } from "./tools.js";
import {
  agentMemoryScope,
  cloneJsonObject,
  cloneJsonValue,
  cloneMemoryItem,
  isPlainObject
} from "./internal-utils.js";

export type ContextBuilderOptions = {
  memory?: MemoryManager;
  tools?: ToolRegistry;
  capabilityRegistry?: CapabilityRegistry;
  memoryLimit?: number;
  recentLimit?: number;
  /** When it implements filterTools, the offered toolset is shaped pre-planning. */
  policy?: PolicyManager;
};

export type ContextBuilderInput = {
  agent: Agent;
  task: Task;
  state: AgentState;
  host: HostContext;
};

export class ContextBuilder {
  readonly #memory: MemoryManager;
  readonly #tools: ToolRegistry;
  readonly #capabilityRegistry?: CapabilityRegistry;
  readonly #policy?: PolicyManager;
  readonly #memoryLimit: number;
  readonly #recentLimit: number;

  constructor(options: ContextBuilderOptions = {}) {
    this.#memory = options.memory ?? new NoopMemory();
    this.#tools = options.tools ?? new ToolRegistry();
    this.#capabilityRegistry = options.capabilityRegistry;
    this.#policy = options.policy;
    this.#memoryLimit = boundedLimit(options.memoryLimit ?? 5);
    this.#recentLimit = boundedLimit(options.recentLimit ?? 10);
  }

  async build(input: ContextBuilderInput): Promise<AgentContext> {
    const fetched = await this.#memory.retrieve({
      tenantId: input.host.tenantId,
      workspaceId: input.host.workspaceId,
      scope: input.agent.memoryScope ?? agentMemoryScope(input.host, input.agent),
      text: buildRecallQuery(input, this.#recentLimit),
      limit: this.#memoryLimit
    });
    const forced = (input.task.seedMemory ?? []).map(cloneMemoryItem);
    const clonedFetched = fetched.map(cloneMemoryItem);
    // Forced items (from seedMemory) take precedence over retrieved items.
    // If seedMemory fills or exceeds memoryLimit, retrieved items are crowded out.
    // This is intentional — callers who set task.seedMemory are explicitly overriding memory retrieval.
    const seen = new Set<string>();
    const merged: MemoryItem[] = [];
    for (const item of [...forced, ...clonedFetched]) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        merged.push(item);
      }
    }
    const retrievedMemory = merged.slice(0, this.#memoryLimit);
    const maxSteps = input.agent.maxSteps ?? 0;

    let availableTools = this.#tools.describe(input.agent.tools);
    if (this.#policy?.filterTools !== undefined) {
      availableTools = await this.#policy.filterTools(availableTools, {
        agent: input.agent,
        host: input.host,
        state: boundedState(input.state)
      });
    }

    const compactedSummary = extractCompactedSummary(input.state.variables);
    const resolvedCapabilities = resolveAgentCapabilities(
      this.#capabilityRegistry,
      input.agent.capabilities,
      input.host
    );

    return {
      agent: input.agent,
      task: input.task,
      host: jsonFriendlyHost(input.host),
      state: boundedState(input.state),
      recentMessages: recentItems(input.state.messages, this.#recentLimit).map(cloneMessage),
      recentActions: recentItems(input.state.actions, this.#recentLimit).map(cloneAction),
      recentObservations: recentItems(input.state.observations, this.#recentLimit).map(
        cloneObservation
      ),
      retrievedMemory,
      availableTools,
      capabilities: resolvedCapabilities.capabilities,
      ...(resolvedCapabilities.denied.length > 0
        ? { deniedCapabilities: resolvedCapabilities.denied }
        : {}),
      ...(resolvedCapabilities.missing.length > 0
        ? { missingCapabilities: resolvedCapabilities.missing }
        : {}),
      ...(() => {
        const goals = deriveGoals(input.state.actions);
        return goals.length > 0 ? { goals } : {};
      })(),
      ...(compactedSummary !== undefined ? { compactedSummary } : {}),
      budgets: {
        maxSteps,
        remainingSteps: Math.max(0, maxSteps - input.state.step)
      }
    };
  }
}

function resolveAgentCapabilities(
  registry: CapabilityRegistry | undefined,
  ids: string[] | undefined,
  host: HostContext
): { capabilities: CapabilityDescriptor[]; denied: CapabilityDenial[]; missing: string[] } {
  if (registry === undefined || ids === undefined || ids.length === 0) {
    return { capabilities: [], denied: [], missing: [] };
  }

  // Surface denied/missing instead of dropping them, so capability gaps are auditable.
  return registry.resolve({ ids, host });
}

const RECALL_QUERY_MAX_CHARS = 2000;
const OBSERVATION_SNIPPET_MAX_CHARS = 200;

/**
 * Compose the memory-recall query so recall FOLLOWS THE RUN, not just the opening
 * task. Keeps `task.input` (the standing intent) and adds where the run actually
 * went — the latest user message and recent successful observation snippets —
 * bounded to a char budget. On turn 1 (no messages/observations yet) this returns
 * exactly `task.input`, so turn-1 behavior and existing replay/tests are unchanged.
 */
function buildRecallQuery(input: ContextBuilderInput, recentLimit: number): string {
  const parts: string[] = [input.task.input];

  // Latest user message (where the user has steered the run), if it adds anything.
  for (let i = input.state.messages.length - 1; i >= 0; i -= 1) {
    const message = input.state.messages[i]!;
    if (message.role === "user") {
      if (message.content !== input.task.input && message.content.length > 0) {
        parts.push(message.content);
      }
      break;
    }
  }

  // Recent successful observation results — "where the run went".
  for (const observation of recentItems(input.state.observations, recentLimit)) {
    if (!observation.success) {
      continue;
    }
    const snippet = observationSnippet(observation.result);
    if (snippet.length > 0) {
      parts.push(snippet);
    }
  }

  return parts.join("\n").slice(0, RECALL_QUERY_MAX_CHARS);
}

function observationSnippet(result: JsonValue | undefined): string {
  if (result === undefined) {
    return "";
  }
  const text = typeof result === "string" ? result : JSON.stringify(result);
  return text.slice(0, OBSERVATION_SNIPPET_MAX_CHARS);
}

function boundedLimit(limit: number): number {
  if (!Number.isFinite(limit)) {
    return 0;
  }

  return Math.max(0, Math.floor(limit));
}

function recentItems<T>(items: T[], limit: number): T[] {
  if (limit === 0) {
    return [];
  }

  return items.slice(-limit);
}

function boundedState(state: AgentState): AgentContextState {
  const contextState: AgentContextState = {
    taskId: state.taskId,
    agentId: state.agentId,
    runId: state.runId,
    tenantId: state.tenantId,
    principalId: state.principalId,
    effectiveScopes: [...state.effectiveScopes],
    status: state.status,
    step: state.step,
    variables: cloneJsonObject(state.variables),
    failureCount: state.failureCount,
    toolCallCount: state.toolCallCount,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    version: state.version
  };

  if (state.workspaceId !== undefined) {
    contextState.workspaceId = state.workspaceId;
  }

  if (state.pendingApproval !== undefined) {
    contextState.pendingApproval = cloneApprovalRequest(state.pendingApproval);
  }

  return contextState;
}

function cloneMessage(message: Message): Message {
  const cloned: Message = {
    id: message.id,
    role: message.role,
    content: message.content,
    createdAt: message.createdAt
  };

  if (message.metadata !== undefined) {
    cloned.metadata = cloneJsonObject(message.metadata);
  }

  return cloned;
}

function cloneAction(action: Action): Action {
  return cloneJsonValue(action) as Action;
}

function cloneObservation(observation: Observation): Observation {
  return cloneJsonValue(observation) as Observation;
}

function cloneApprovalRequest(
  approvalRequest: NonNullable<AgentContextState["pendingApproval"]>
): NonNullable<AgentContextState["pendingApproval"]> {
  return {
    id: approvalRequest.id,
    action: cloneAction(approvalRequest.action),
    reason: approvalRequest.reason,
    createdAt: approvalRequest.createdAt
  };
}

function jsonFriendlyHost(host: HostContext): HostContext {
  const contextHost: HostContext = {
    tenantId: host.tenantId,
    principal: {
      id: host.principal.id,
      type: host.principal.type,
      tenantId: host.principal.tenantId
    },
    effectiveScopes: [...host.effectiveScopes]
  };

  if (host.workspaceId !== undefined) {
    contextHost.workspaceId = host.workspaceId;
  }

  if (host.principal.displayName !== undefined) {
    contextHost.principal.displayName = host.principal.displayName;
  }

  if (host.principal.roles !== undefined) {
    contextHost.principal.roles = [...host.principal.roles];
  }

  if (host.principal.metadata !== undefined) {
    contextHost.principal.metadata = sanitizeJsonObject(host.principal.metadata);
  }

  if (host.credentialRefs !== undefined) {
    contextHost.credentialRefs = host.credentialRefs.map((credential) => {
      const credentialRef: NonNullable<HostContext["credentialRefs"]>[number] = {
        id: credential.id,
        provider: credential.provider,
        scope: credential.scope,
        tenantId: credential.tenantId
      };
      if (credential.workspaceId !== undefined) {
        credentialRef.workspaceId = credential.workspaceId;
      }
      if (credential.expiresAt !== undefined) {
        credentialRef.expiresAt = credential.expiresAt;
      }
      if (credential.metadata !== undefined) {
        credentialRef.metadata = sanitizeJsonObject(credential.metadata);
      }
      return credentialRef;
    });
  }

  if (host.assets !== undefined) {
    contextHost.assets = host.assets.map((asset) => {
      const a: NonNullable<HostContext["assets"]>[number] = {
        name: asset.name,
        type: asset.type
      };
      if (asset.description !== undefined) {
        a.description = asset.description;
      }
      if (asset.metadata !== undefined) {
        a.metadata = sanitizeJsonObject(asset.metadata);
      }
      return a;
    });
  }

  if (host.traceId !== undefined) {
    contextHost.traceId = host.traceId;
  }

  if (host.correlationId !== undefined) {
    contextHost.correlationId = host.correlationId;
  }

  if (host.idempotencyKey !== undefined) {
    contextHost.idempotencyKey = host.idempotencyKey;
  }

  if (host.environment !== undefined) {
    contextHost.environment = {
      id: host.environment.id,
      kind: host.environment.kind,
      tenantId: host.environment.tenantId
    };
    if (host.environment.workspaceId !== undefined) {
      contextHost.environment.workspaceId = host.environment.workspaceId;
    }
    if (host.environment.networkPolicy !== undefined) {
      contextHost.environment.networkPolicy = sanitizeJsonObject(host.environment.networkPolicy);
    }
    if (host.environment.sandboxPolicy !== undefined) {
      contextHost.environment.sandboxPolicy = sanitizeJsonObject(host.environment.sandboxPolicy);
    }
    if (host.environment.metadata !== undefined) {
      contextHost.environment.metadata = sanitizeJsonObject(host.environment.metadata);
    }
  }

  if (host.metadata !== undefined) {
    contextHost.metadata = sanitizeJsonObject(host.metadata);
  }

  return contextHost;
}

function sanitizeJsonObject(value: unknown): JsonObject {
  if (!isPlainObject(value)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value).flatMap(([key, nested]) => {
      const sanitized = sanitizeJsonValue(nested);
      return sanitized === undefined ? [] : [[key, sanitized]];
    })
  );
}

function sanitizeJsonValue(value: unknown): JsonValue | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }

  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }

  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      const sanitized = sanitizeJsonValue(item);
      return sanitized === undefined ? [] : [sanitized];
    });
  }

  if (isPlainObject(value)) {
    return sanitizeJsonObject(value);
  }

  return undefined;
}

function extractCompactedSummary(variables: JsonObject): string | undefined {
  const ctx = variables.compactedContext;
  if (
    ctx !== null &&
    typeof ctx === "object" &&
    !Array.isArray(ctx) &&
    typeof (ctx as Record<string, unknown>).summary === "string"
  ) {
    const summary = (ctx as Record<string, unknown>).summary as string;
    return summary.length > 0 ? summary : undefined;
  }

  return undefined;
}
