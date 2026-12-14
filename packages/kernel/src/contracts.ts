// Modified from @agentic-kernel/core 0.9.0: trimmed for this cell (ADR-SSF2QWMF).
/**
 * The kernel's data contracts. This is a fork of `@agentic-kernel/core` trimmed
 * to what this cell uses (see ADR-SSF2QWMF): a planner emits `tool_call` and
 * `final_answer` and nothing else, so the action set, the approval flow, the
 * delegation/schedule/goal machinery and the capability registry are gone.
 */

export const AGENT_KERNEL_SCHEMA_VERSION = "2026-07-12.1" as const;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export type PlannerChunk = {
  type: "thinking" | "text";
  content: string;
  index: number;
};

export type AgentStatus = "running" | "completed" | "failed" | "stopped";

export function isTerminalStatus(status: AgentStatus): boolean {
  return status === "completed" || status === "failed" || status === "stopped";
}

export type Principal = {
  id: string;
  type: "user" | "service_account" | "scheduler" | "agent" | "system";
  tenantId: string;
  displayName?: string;
  roles?: string[];
  metadata?: JsonObject;
};

export type CredentialRef = {
  id: string;
  provider: string;
  scope: string;
  tenantId: string;
  workspaceId?: string;
  expiresAt?: string;
  metadata?: JsonObject;
};

export type EnvironmentDescriptor = {
  id: string;
  kind: string;
  tenantId: string;
  workspaceId?: string;
  networkPolicy?: JsonObject;
  sandboxPolicy?: JsonObject;
  metadata?: JsonObject;
};

export type EnvironmentAsset = {
  name: string;
  type: string;
  description?: string;
  metadata?: JsonObject;
};

export type HostContext = {
  tenantId: string;
  workspaceId?: string;
  principal: Principal;
  effectiveScopes: string[];
  credentialRefs?: CredentialRef[];
  assets?: EnvironmentAsset[];
  traceId?: string;
  correlationId?: string;
  idempotencyKey?: string;
  environment?: EnvironmentDescriptor;
  metadata?: JsonObject;
};

export type RuntimeControl = {
  abortSignal?: AbortSignal;
};

/**
 * Token usage for a single model call (e.g. one planning round). The kernel does
 * not produce these numbers — planners report them (read from the provider
 * response, or estimated on-device); the runtime records and aggregates them. No
 * pricing/cost lives here: cost is a host concern derived from these counts.
 */
export type TokenUsage = {
  /** Prompt tokens for this call, cache traffic included when the provider reports it. */
  inputTokens: number;
  /** Completion tokens, reasoning included when the provider counts it there. */
  outputTokens: number;
  totalTokens: number;
  /**
   * Optional provider buckets. A bucket nobody reported stays absent: zero
   * would read as "no cache traffic" rather than "not reported".
   */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  uncachedInputTokens?: number;
  /** The reasoning subset of `outputTokens`, when reported. */
  reasoningTokens?: number;
  /** Model that produced the usage, when known. */
  model?: string;
  /** Planner-specific notes, e.g. `{ estimated: true }` for on-device estimates. */
  metadata?: JsonObject;
};

export type Agent = {
  id: string;
  name: string;
  role: string;
  goal: string;
  instructions: string;
  tools: string[];
  memoryScope?: string;
  maxSteps?: number;
  metadata?: JsonObject;
};

export type Task = {
  id: string;
  input: string;
  initialVariables?: JsonObject;
  seedMemory?: MemoryItem[];
  createdAt?: string;
  metadata?: JsonObject;
};

export type Message = {
  id: string;
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  createdAt: string;
  metadata?: JsonObject;
  /**
   * Opaque provider reasoning state that must round-trip VERBATIM for multi-turn
   * continuity (e.g. Claude extended-thinking blocks with their encrypted
   * signature). The kernel never inspects it; it persists it in the event log so
   * a resumed run hands the provider back exactly what it emitted. Planners set
   * it; hosts and the kernel treat it as opaque.
   */
  providerMetadata?: JsonObject;
};

export type ToolCallAction = {
  id: string;
  type: "tool_call";
  reason?: string;
  toolName: string;
  arguments: JsonObject;
  idempotencyKey?: string;
  createdAt: string;
  /** Opaque provider reasoning state (see {@link Message.providerMetadata}). */
  providerMetadata?: JsonObject;
};

export type FinalAnswerAction = {
  id: string;
  type: "final_answer";
  reason?: string;
  content: string;
  artifacts?: string[];
  createdAt: string;
  /** Opaque provider reasoning state (see {@link Message.providerMetadata}). */
  providerMetadata?: JsonObject;
};

/**
 * What a planner may ask the runtime to do. Tool calls and a final answer are
 * the whole vocabulary this cell needs; a planner that wants to say something
 * without acting says it as the final answer.
 */
export type Action = ToolCallAction | FinalAnswerAction;

/** Structured classification of a failed tool observation. One value per failure branch in the executor. */
export type ToolFailureCode =
  | "tool_not_found"
  | "policy_denied"
  | "sanitize_failed"
  | "schema_validation_failed"
  | "semantic_validation_failed"
  | "missing_scopes"
  | "non_serializable_result"
  | "output_schema_failed"
  | "handler_error";

export type Observation = {
  id: string;
  actionId: string;
  success: boolean;
  result?: JsonValue;
  error?: string;
  errorCode?: ToolFailureCode;
  latencyMs?: number;
  startedAt: string;
  completedAt: string;
  retryCount?: number;
  metadata?: JsonObject;
};

export type MemoryItem = {
  id: string;
  scope: string;
  kind: "preference" | "fact" | "summary" | "lesson" | "artifact" | "transient";
  content: string;
  metadata?: JsonObject;
  sourceTaskId?: string;
  sourceObservationId?: string;
  sourceEventIds?: string[];
  visibility?: "private" | "project" | "team" | string;
  confidence?: number;
  writePolicy?: "read_only" | "proposal_only" | "agent_write" | "human_approved" | string;
  embeddingRef?: string;
  supersedes?: string;
  createdAt: string;
  expiresAt?: string;
  tombstonedAt?: string;
  score?: number;
};

export type PolicyDecision =
  | { decision: "allow"; reason: string; sources: string[]; metadata?: JsonObject }
  | {
      decision: "deny";
      reason: string;
      sources: string[];
      violations: string[];
      metadata?: JsonObject;
    }
  | { decision: "stop"; reason: string; sources: string[]; metadata?: JsonObject };

export type ExecutionLogEntry = {
  schemaVersion: typeof AGENT_KERNEL_SCHEMA_VERSION;
  id: string;
  runId: string;
  sequence: number;
  type:
    | "task_started"
    | "context_built"
    | "memory_injected"
    | "memory_retrieved"
    | "action_selected"
    | "policy_decision"
    | "tool_started"
    | "tool_progress"
    | "tool_completed"
    | "tool_failed"
    | "observation_recorded"
    | "state_snapshot"
    | "task_completed"
    | "task_stopped"
    | "task_failed"
    | "budget_exhausted"
    | "reasoning_chunk"
    | "token_usage"
    | "user_message";
  timestamp: string;
  payload: JsonObject;
  traceId?: string;
  principalId: string;
  tenantId: string;
  workspaceId?: string;
  redactionPolicy?: "none" | "redact_payload";
};

export type AgentEvent = Omit<ExecutionLogEntry, "schemaVersion" | "sequence"> & {
  agentId?: string;
  taskId?: string;
  step?: number;
};

export type AgentState = {
  taskId: string;
  agentId: string;
  runId: string;
  tenantId: string;
  workspaceId?: string;
  principalId: string;
  effectiveScopes: string[];
  status: AgentStatus;
  step: number;
  messages: Message[];
  actions: Action[];
  observations: Observation[];
  /** Durable host/runtime scratch state. Resume loads it via `StateStore.load`. */
  variables: JsonObject;
  failureCount: number;
  toolCallCount: number;
  /** Cumulative token usage reported by planners across the run. */
  tokenUsage?: TokenUsage;
  schemaVersion: typeof AGENT_KERNEL_SCHEMA_VERSION;
  createdAt: string;
  updatedAt: string;
  version: number;
};

export type AgentContext = {
  agent: Agent;
  task: Task;
  host: HostContext;
  state: AgentContextState;
  recentMessages: Message[];
  recentActions: Action[];
  recentObservations: Observation[];
  retrievedMemory: MemoryItem[];
  availableTools: ToolDescription[];
  budgets: {
    maxSteps: number;
    remainingSteps: number;
  };
};

export type AgentContextState = {
  taskId: string;
  agentId: string;
  runId: string;
  tenantId: string;
  workspaceId?: string;
  principalId: string;
  effectiveScopes: string[];
  status: AgentStatus;
  step: number;
  variables: JsonObject;
  failureCount: number;
  toolCallCount: number;
  createdAt: string;
  updatedAt: string;
  version: number;
};

export type ToolDescription = {
  name: string;
  description: string;
  inputSchema: JsonObject;
  sideEffectLevel: "none" | "read" | "write" | "destructive";
  requiredScopes: string[];
};

export type AgentResult =
  | { status: "completed"; output: string; state: AgentState }
  | { status: "stopped"; reason: string; state: AgentState }
  | { status: "failed"; error: string; state: AgentState };
