import { AGENT_KERNEL_SCHEMA_VERSION } from "./contracts.js";
import type {
  Action,
  AgentState,
  ApprovalRequest,
  ExecutionLogEntry,
  JsonObject,
  Message,
  Observation
} from "./contracts.js";

export type ReplayAgentStateOptions = {
  variables?: JsonObject;
};

/**
 * Reconstruct an AgentState VIEW from an ordered execution log.
 *
 * Equivalence scope: replay reconstructs `actions`, `observations`, `messages`
 * (kernel-injected user/reflection messages carry their content in the log),
 * `status`, `step`, `toolCallCount`, `failureCount`, and `compactedContext`. It does NOT
 * reconstruct arbitrary `variables` — those are durable StateStore state and are
 * not derivable from the log (pass known values via `options.variables`). To
 * RESUME execution use `StateStore.load`, never a replayed view, because policy
 * may depend on variables the log cannot reproduce.
 */
export function replayAgentStateFromLog(
  entries: ExecutionLogEntry[],
  options: ReplayAgentStateOptions = {}
): AgentState {
  if (entries.length === 0) {
    throw new Error("execution_log_empty");
  }

  const ordered = [...entries].sort((a, b) => a.sequence - b.sequence);
  const started = ordered.find((entry) => entry.type === "task_started");
  if (started === undefined) {
    throw new Error("task_started_not_found");
  }

  const agentId = stringPayload(started.payload.agentId);
  const taskId = stringPayload(started.payload.taskId);
  if (agentId === undefined || taskId === undefined) {
    throw new Error("task_started_identity_missing");
  }

  const state: AgentState = {
    taskId,
    agentId,
    runId: started.runId,
    tenantId: started.tenantId,
    workspaceId: started.workspaceId,
    principalId: started.principalId,
    effectiveScopes: stringArrayPayload(started.payload.effectiveScopes),
    status: "running",
    step: 0,
    messages: [],
    actions: [],
    observations: [],
    variables: structuredClone(options.variables ?? {}),
    failureCount: 0,
    toolCallCount: 0,
    createdAt: started.timestamp,
    updatedAt: ordered.at(-1)?.timestamp ?? started.timestamp,
    version: ordered.length,
    schemaVersion: AGENT_KERNEL_SCHEMA_VERSION
  };

  // O(1) membership/type lookups while folding entries — a linear scan per
  // entry would make replaying long runs O(N²).
  const index: ReplayIndex = {
    actionIds: new Set(),
    actionTypeById: new Map(),
    observationIds: new Set()
  };
  for (const entry of ordered) {
    applyEntry(state, entry, index);
  }

  // Every field of `state` was freshly constructed above (payloads are cloned
  // as they are read), so the state can be handed out without another clone.
  return state;
}

type ReplayIndex = {
  actionIds: Set<string>;
  actionTypeById: Map<string, Action["type"]>;
  observationIds: Set<string>;
};

function applyEntry(state: AgentState, entry: ExecutionLogEntry, index: ReplayIndex): void {
  state.updatedAt = entry.timestamp;

  switch (entry.type) {
    case "action_selected": {
      const action = actionPayload(entry.payload.action);
      if (action !== undefined && !index.actionIds.has(action.id)) {
        state.actions.push(action);
        index.actionIds.add(action.id);
        index.actionTypeById.set(action.id, action.type);
      }
      if (action?.type === "ask_user" && state.status === "running") {
        state.status = "waiting_for_user";
      }
      return;
    }
    case "policy_decision": {
      if (entry.payload.decision === "require_approval") {
        const approval = approvalPayload(entry.payload.approvalRequest);
        if (approval !== undefined) {
          state.pendingApproval = approval;
          state.status = "waiting_for_approval";
        }
      } else if (entry.payload.decision === "deny" || entry.payload.decision === "stop") {
        // Since 2026-07-12.1 a DENIED action stays in live state (the denial is
        // a recoverable observation), so replay keeps it too — but marks it so
        // its policy_denied observation never counts as a tool call. Stopped
        // actions, and denials in OLDER logs, were never added to live state,
        // so those are still dropped (per-entry schemaVersion decides).
        const denyKeepsAction =
          entry.payload.decision === "deny" && String(entry.schemaVersion) >= "2026-07-12.1";
        if (denyKeepsAction) {
          const actionId = entry.payload.actionId;
          if (typeof actionId === "string") {
            index.actionTypeById.set(actionId, "thought"); // not a tool call
          }
          return;
        }
        const actionId = entry.payload.actionId;
        if (typeof actionId === "string" && index.actionIds.has(actionId)) {
          // Denials always target the most recently selected action, so check
          // the tail first and fall back to a scan only for malformed logs.
          const last = state.actions.at(-1);
          if (last !== undefined && last.id === actionId) {
            state.actions.pop();
          } else {
            const position = state.actions.findIndex((item) => item.id === actionId);
            if (position >= 0) {
              state.actions.splice(position, 1);
            }
          }
          index.actionIds.delete(actionId);
          index.actionTypeById.delete(actionId);
        }
      }
      return;
    }
    case "approval_requested": {
      const approval = approvalPayload(entry.payload.approvalRequest);
      if (approval !== undefined) {
        state.pendingApproval = approval;
        state.status = "waiting_for_approval";
      }
      return;
    }
    case "approval_resolved": {
      delete state.pendingApproval;
      if (entry.payload.decision === "approved") {
        state.status = "running";
      }
      return;
    }
    case "task_scheduled": {
      if (state.status === "running") {
        state.status = "waiting_for_schedule";
      }
      return;
    }
    case "observation_recorded": {
      const observation = observationPayload(entry.payload.observation);
      if (observation !== undefined && !index.observationIds.has(observation.id)) {
        state.observations.push(observation);
        index.observationIds.add(observation.id);
        state.step += 1;
        if (countsAsToolCall(index, observation)) {
          state.toolCallCount += 1;
        }
        if (!observation.success) {
          state.failureCount += 1;
        }
      }
      if (state.status !== "failed" && state.status !== "stopped") {
        state.status = "running";
      }
      return;
    }
    case "user_message": {
      const message = messagePayload(entry);
      if (message !== undefined) {
        state.messages.push(message);
      }
      if (state.status === "waiting_for_user") {
        state.status = "running";
      }
      return;
    }
    case "reflection_injected": {
      const message = messagePayload(entry);
      if (message !== undefined) {
        state.messages.push(message);
      }
      return;
    }
    case "token_usage": {
      const current = state.tokenUsage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      const model = stringPayload(entry.payload.model) ?? current.model;
      const add = (key: "cacheReadTokens" | "cacheWriteTokens" | "uncachedInputTokens" | "reasoningTokens"): number | undefined => {
        const reported = entry.payload[key];
        if (typeof reported !== "number") return current[key];
        return (current[key] ?? 0) + reported;
      };
      const cacheReadTokens = add("cacheReadTokens");
      const cacheWriteTokens = add("cacheWriteTokens");
      const uncachedInputTokens = add("uncachedInputTokens");
      const reasoningTokens = add("reasoningTokens");
      state.tokenUsage = {
        inputTokens: current.inputTokens + numberPayload(entry.payload.inputTokens),
        outputTokens: current.outputTokens + numberPayload(entry.payload.outputTokens),
        totalTokens: current.totalTokens + numberPayload(entry.payload.totalTokens),
        ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
        ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
        ...(uncachedInputTokens === undefined ? {} : { uncachedInputTokens }),
        ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
        ...(model === undefined ? {} : { model })
      };
      return;
    }
    case "compact_boundary": {
      const summary = stringPayload(entry.payload.summary);
      state.variables.compactedContext = {
        summary: summary ?? "",
        boundary: cloneJsonObject(entry.payload.boundary)
      };
      return;
    }
    case "task_completed":
      state.status = "completed";
      delete state.pendingApproval;
      return;
    case "task_stopped":
      state.status = "stopped";
      delete state.pendingApproval;
      return;
    case "task_failed":
      state.status = "failed";
      delete state.pendingApproval;
      return;
    default:
      return;
  }
}

function actionPayload(value: unknown): Action | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.type !== "string") {
    return undefined;
  }

  return structuredClone(value) as Action;
}

function approvalPayload(value: unknown): ApprovalRequest | undefined {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.reason !== "string" ||
    typeof value.createdAt !== "string"
  ) {
    return undefined;
  }
  const action = actionPayload(value.action);
  if (action === undefined) {
    return undefined;
  }

  return {
    id: value.id,
    action,
    reason: value.reason,
    createdAt: value.createdAt
  };
}

function observationPayload(value: unknown): Observation | undefined {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.actionId !== "string" ||
    typeof value.success !== "boolean" ||
    typeof value.startedAt !== "string" ||
    typeof value.completedAt !== "string"
  ) {
    return undefined;
  }

  return structuredClone(value) as Observation;
}

function countsAsToolCall(index: ReplayIndex, observation: Observation): boolean {
  const actionType = index.actionTypeById.get(observation.actionId);
  return actionType === undefined || actionType === "tool_call";
}

/** Reconstruct the kernel-injected user Message carried by a
 * user_message/reflection_injected payload (absent in pre-2026-07-11 logs). */
function messagePayload(entry: ExecutionLogEntry): Message | undefined {
  const id = stringPayload(entry.payload.messageId);
  const content = stringPayload(entry.payload.content);
  if (id === undefined || content === undefined) {
    return undefined;
  }
  return {
    id,
    role: "user",
    content,
    createdAt: stringPayload(entry.payload.createdAt) ?? entry.timestamp
  };
}

function stringPayload(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberPayload(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function stringArrayPayload(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function cloneJsonObject(value: unknown): JsonObject {
  return isRecord(value) ? (structuredClone(value) as JsonObject) : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
