export const AGENT_KERNEL_SCHEMA_VERSION = "2026-07-12.1" as const;

/** Every schema version this kernel has ever written, oldest first — the
 * migration chain in migrate.ts upgrades along this list. */
export const AGENT_KERNEL_SCHEMA_VERSIONS = [
  "2026-05-28.1",
  "2026-07-11.1",
  "2026-07-12.1"
] as const;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export type PlannerChunk = {
  type: "thinking" | "text";
  content: string;
  index: number;
};

export type AgentStatus =
  | "running"
  | "completed"
  | "failed"
  | "stopped"
  | "waiting_for_user"
  | "waiting_for_approval"
  | "waiting_for_schedule";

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
 * Kernel-enforced, planner/policy-independent bounds on a single run.
 *
 * Unlike policy budgets (which only constrain step-consuming actions), RunBudget
 * is checked by the runtime before every planning round, so it also bounds
 * non-progress loops (e.g. a planner that only emits `thought` actions). When a
 * bound is hit the run transitions to `stopped` with reason
 * `budget_exhausted:<bound>` and emits a `budget_exhausted` event.
 */
/**
 * Token usage for a single model call (e.g. one planning round). The kernel does
 * not produce these numbers — adapters report them (read from the provider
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
  /** Adapter-specific notes, e.g. `{ estimated: true }` for on-device estimates. */
  metadata?: JsonObject;
};

export type RunBudget = {
  /** Max planning rounds, counted regardless of action type. Bounds thought loops. */
  maxIterations?: number;
  /** Max successful/failed tool-call observations. */
  maxToolCalls?: number;
  /** Max failed observations before stopping. */
  maxFailures?: number;
  /** Wall-clock deadline in milliseconds, measured from run creation via the injected Clock. */
  maxWallClockMs?: number;
  /** Max consecutive non-progress actions (thought/ask) with no intervening tool or delegation observation. */
  maxConsecutiveNonProgress?: number;
  /** Max simultaneously-open self-managed goals (push_goal without complete_goal). */
  maxGoalDepth?: number;
  /** Max cumulative total tokens (input + output) reported across the run. */
  maxTotalTokens?: number;
  /** Max cumulative input/prompt tokens reported across the run. */
  maxInputTokens?: number;
  /** Max cumulative output/completion tokens reported across the run. */
  maxOutputTokens?: number;
  /**
   * Self-correction: on hitting the non-progress bound, `reflect` injects a
   * reflection message and lets the planner re-strategize (up to `maxReflections`
   * times, the bound growing each round) instead of stopping. Defaults to `stop`.
   */
  onNonProgress?: "stop" | "reflect";
  /** Max stall reflections before stopping (only used when onNonProgress is "reflect"). */
  maxReflections?: number;
};

export type Agent = {
  id: string;
  name: string;
  role: string;
  goal: string;
  instructions: string;
  tools: string[];
  capabilities?: string[];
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
   * signature). The kernel never inspects it; it persists it in the event log
   * and reconstructs it on replay so a resumed run hands the provider back
   * exactly what it emitted. Adapters set it; hosts and the kernel treat it as
   * opaque.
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

export type AskUserAction = {
  id: string;
  type: "ask_user";
  reason?: string;
  question: string;
  expectedResponseShape?: JsonObject;
  createdAt: string;
  /** Opaque provider reasoning state (see {@link Message.providerMetadata}). */
  providerMetadata?: JsonObject;
};

export type StopAction = {
  id: string;
  type: "stop";
  reason: string;
  createdAt: string;
};

/**
 * @deprecated Legacy reserved action. The core runtime does not execute it and
 * the OpenAI adapter no longer emits it; policy denies it explicitly. Use
 * `spawn_subagent`/`join_subagent`/`cancel_subagent` for delegation.
 */
export type DelegateAction = {
  id: string;
  type: "delegate";
  reason?: string;
  targetAgentId: string;
  taskInput: string;
  createdAt: string;
};

export type SubagentTaskSpec = {
  id?: string;
  input: string;
  initialVariables?: JsonObject;
  seedMemory?: MemoryItem[];
  expectedOutputShape?: JsonObject;
  metadata?: JsonObject;
};

export type SubagentBudget = {
  maxSteps?: number;
  maxToolCalls?: number;
  maxRuntimeMs?: number;
  maxChildRuns?: number;
  maxConcurrentChildRuns?: number;
  maxDepth?: number;
};

export type SpawnSubagentAction = {
  id: string;
  type: "spawn_subagent";
  reason?: string;
  subagent: Agent;
  task: SubagentTaskSpec;
  budget?: SubagentBudget;
  joinStrategy?: "wait" | "async";
  createdAt: string;
};

export type JoinSubagentAction = {
  id: string;
  type: "join_subagent";
  reason?: string;
  subtaskId: string;
  createdAt: string;
};

export type CancelSubagentAction = {
  id: string;
  type: "cancel_subagent";
  reason: string;
  subtaskId: string;
  createdAt: string;
};

export type ThoughtAction = {
  id: string;
  type: "thought";
  content: string;
  model?: string;
  createdAt: string;
  /** Opaque provider reasoning state (see {@link Message.providerMetadata}). */
  providerMetadata?: JsonObject;
};

export type PushGoalAction = {
  id: string;
  type: "push_goal";
  reason?: string;
  goal: string;
  parentGoalId?: string;
  createdAt: string;
};

export type CompleteGoalAction = {
  id: string;
  type: "complete_goal";
  reason?: string;
  goalId: string;
  createdAt: string;
};

/**
 * Proactive self-scheduling: pause the run until a delay elapses or an event
 * fires. The kernel only records the intent and surfaces it as
 * `waiting_for_schedule`; a host/scheduler decides when to `resume`.
 */
export type ScheduleAction = {
  id: string;
  type: "schedule";
  reason?: string;
  resumeAfterMs?: number;
  waitForEvent?: string;
  createdAt: string;
};

export type Action =
  | ToolCallAction
  | FinalAnswerAction
  | AskUserAction
  | StopAction
  | DelegateAction
  | SpawnSubagentAction
  | JoinSubagentAction
  | CancelSubagentAction
  | ThoughtAction
  | PushGoalAction
  | CompleteGoalAction
  | ScheduleAction;

/** The pending schedule surfaced on a `waiting_for_schedule` result. */
export type ScheduleRequest = {
  actionId: string;
  resumeAfterMs?: number;
  waitForEvent?: string;
  reason?: string;
};

/**
 * A self-managed goal, derived (not stored) from `push_goal`/`complete_goal`
 * actions in the execution history. Exposed on `AgentContext.goals` so a planner
 * can decompose its own work; replay reconstructs it for free from the actions.
 */
export type GoalFrame = {
  id: string;
  statement: string;
  parentGoalId?: string;
  status: "open" | "completed";
};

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
  | {
      decision: "require_approval";
      reason: string;
      sources: string[];
      approvalRequest: ApprovalRequest;
      metadata?: JsonObject;
    }
  | { decision: "stop"; reason: string; sources: string[]; metadata?: JsonObject };

export type ApprovalRequest = {
  id: string;
  action: Action;
  reason: string;
  createdAt: string;
};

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
    | "memory_written"
    | "memory_write_proposed"
    | "memory_superseded"
    | "memory_tombstoned"
    | "compaction_started"
    | "compaction_completed"
    | "compact_boundary"
    | "action_selected"
    | "policy_decision"
    | "approval_requested"
    | "approval_resolved"
    | "delegation_started"
    | "delegation_completed"
    | "delegation_failed"
    | "tool_started"
    | "tool_progress"
    | "tool_completed"
    | "tool_failed"
    | "observation_recorded"
    | "coordination_event"
    | "state_snapshot"
    | "task_completed"
    | "task_stopped"
    | "task_failed"
    | "budget_exhausted"
    | "reasoning_chunk"
    | "reflection_injected"
    | "task_scheduled"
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
  /**
   * Durable host/runtime scratch state (e.g. compactedContext, delegation depth).
   * NOT reconstructable from the execution log — `replayAgentStateFromLog` does
   * not restore it. Resume must load state via `StateStore.load`, not replay.
   */
  variables: JsonObject;
  failureCount: number;
  toolCallCount: number;
  /** Cumulative token usage reported by planners/adapters across the run. */
  tokenUsage?: TokenUsage;
  pendingApproval?: ApprovalRequest;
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
  capabilities?: CapabilityDescriptor[];
  /** Declared capabilities the host context was not authorized for (missing credential/environment). */
  deniedCapabilities?: { id: string; reason: string }[];
  /** Declared capability ids that are not registered. */
  missingCapabilities?: string[];
  goals?: GoalFrame[];
  compactedSummary?: string;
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
  pendingApproval?: ApprovalRequest;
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

export type CapabilityKind =
  | "model"
  | "tool"
  | "memory"
  | "planner"
  | "policy"
  | "observer"
  | "environment"
  | "scheduler"
  | string;

export type CapabilityDescriptor = {
  id: string;
  kind: CapabilityKind;
  version: string;
  owner: string;
  description: string;
  inputSchema: JsonObject;
  outputSchema: JsonObject;
  sideEffectLevel: "none" | "read" | "write" | "destructive";
  requiredScopes: string[];
  requiredCredentials: CredentialRef[];
  runtimeTraits: JsonObject;
  costModel: JsonObject;
  limits: JsonObject;
  auditPolicy: JsonObject;
  dependencies?: CapabilityRequirement[];
  requiredEnvironmentKinds?: string[];
  metadata?: JsonObject;
};

export type CapabilityRequirement = {
  id: string;
  kind?: CapabilityKind;
  version?: string;
};

export type AgentResult =
  | { status: "completed"; output: string; state: AgentState }
  | { status: "stopped"; reason: string; state: AgentState }
  | { status: "failed"; error: string; state: AgentState }
  | { status: "waiting_for_user"; output: string; state: AgentState }
  | { status: "waiting_for_approval"; approvalRequest: ApprovalRequest; state: AgentState }
  | { status: "waiting_for_schedule"; scheduleRequest: ScheduleRequest; state: AgentState };
