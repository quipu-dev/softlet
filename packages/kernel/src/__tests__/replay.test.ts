import { describe, expect, it } from "vitest";
import {
  AGENT_KERNEL_SCHEMA_VERSION,
  replayAgentStateFromLog,
  type Action,
  type ExecutionLogEntry,
  type Observation
} from "../index.js";

const action: Action = {
  id: "action-1",
  type: "tool_call",
  toolName: "echo",
  arguments: { text: "hello" },
  createdAt: "2026-05-28T00:00:01.000Z"
};

const observation: Observation = {
  id: "observation-1",
  actionId: "action-1",
  success: true,
  result: { echoed: "hello" },
  startedAt: "2026-05-28T00:00:02.000Z",
  completedAt: "2026-05-28T00:00:03.000Z",
  latencyMs: 1000
};

describe("execution log replay", () => {
  it("derives running state, counters, actions, observations, and compact summaries", () => {
    const state = replayAgentStateFromLog([
      entry(1, "task_started", {
        agentId: "agent-1",
        taskId: "task-1",
        effectiveScopes: ["tool.read"]
      }),
      entry(2, "action_selected", {
        actionId: action.id,
        actionType: action.type,
        action
      }),
      entry(3, "observation_recorded", {
        actionId: action.id,
        observationId: observation.id,
        success: true,
        observation
      }),
      entry(4, "compact_boundary", {
        summary: "Older context was compacted.",
        boundary: {
          runId: "run-1",
          sourceEventIds: ["event-1"],
          sourceMessageIds: [],
          sourceActionIds: [action.id],
          sourceObservationIds: [observation.id]
        }
      })
    ]);

    expect(state).toMatchObject({
      runId: "run-1",
      taskId: "task-1",
      agentId: "agent-1",
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      principalId: "user-1",
      effectiveScopes: ["tool.read"],
      status: "running",
      step: 1,
      failureCount: 0,
      toolCallCount: 1,
      variables: {
        compactedContext: {
          summary: "Older context was compacted."
        }
      }
    });
    expect(state.actions).toEqual([action]);
    expect(state.observations).toEqual([observation]);
    expect(state.version).toBe(4);
  });

  it("keeps a policy-denied action in the reconstructed state (2026-07-12.1 semantics)", () => {
    // Since 2026-07-12.1 a denial is a recoverable observation: the planned
    // action stays in live state, so replay keeps it too. (Older logs keep the
    // old exclusion semantics — covered in deny-observe.test.ts.)
    const denied: Action = {
      id: "action-deny",
      type: "tool_call",
      toolName: "wipe_database",
      arguments: { confirm: true },
      createdAt: "2026-05-28T00:00:02.000Z"
    };
    const state = replayAgentStateFromLog([
      entry(1, "task_started", { agentId: "agent-1", taskId: "task-1" }),
      entry(2, "action_selected", { actionId: denied.id, actionType: denied.type, action: denied }),
      entry(3, "policy_decision", {
        actionId: denied.id,
        decision: "deny",
        reason: "tool_not_allowed",
        sources: ["policy"],
        violations: ["tool_not_allowed"]
      }),
      entry(4, "task_failed", { reason: "tool_not_allowed" })
    ]);
    expect(state.actions.map((action) => action.id)).toEqual(["action-deny"]);
    expect(state.status).toBe("failed");
  });

  it("excludes a policy-stopped action from the reconstructed state", () => {
    const stopped: Action = {
      id: "action-stop",
      type: "tool_call",
      toolName: "search",
      arguments: {},
      createdAt: "2026-05-28T00:00:02.000Z"
    };
    const state = replayAgentStateFromLog([
      entry(1, "task_started", { agentId: "agent-1", taskId: "task-1" }),
      entry(2, "action_selected", {
        actionId: stopped.id,
        actionType: stopped.type,
        action: stopped
      }),
      entry(3, "policy_decision", {
        actionId: stopped.id,
        decision: "stop",
        reason: "budget_exhausted",
        sources: ["budget"]
      }),
      entry(4, "task_stopped", { reason: "budget_exhausted" })
    ]);
    expect(state.actions).toHaveLength(0);
    expect(state.status).toBe("stopped");
  });

  it("keeps both an allowed action and a denied one (denials are recoverable)", () => {
    const allowed: Action = {
      id: "a-allow",
      type: "tool_call",
      toolName: "search",
      arguments: {},
      createdAt: "2026-05-28T00:00:01.000Z"
    };
    const denied: Action = {
      id: "a-deny",
      type: "tool_call",
      toolName: "wipe_database",
      arguments: {},
      createdAt: "2026-05-28T00:00:03.000Z"
    };
    const state = replayAgentStateFromLog([
      entry(1, "task_started", { agentId: "agent-1", taskId: "task-1" }),
      entry(2, "action_selected", {
        actionId: allowed.id,
        actionType: allowed.type,
        action: allowed
      }),
      entry(3, "policy_decision", {
        actionId: allowed.id,
        decision: "allow",
        reason: "ok",
        sources: ["policy"]
      }),
      entry(4, "action_selected", { actionId: denied.id, actionType: denied.type, action: denied }),
      entry(5, "policy_decision", {
        actionId: denied.id,
        decision: "deny",
        reason: "no",
        sources: ["policy"],
        violations: ["x"]
      })
    ]);
    expect(state.actions.map((a) => a.id)).toEqual(["a-allow", "a-deny"]);
  });

  it("derives waiting approval and terminal states from policy and lifecycle events", () => {
    const approvalAction: Action = {
      id: "action-email",
      type: "tool_call",
      toolName: "send_email",
      arguments: { to: "a@example.com", body: "hello" },
      createdAt: "2026-05-28T00:00:01.000Z"
    };
    const waiting = replayAgentStateFromLog([
      entry(1, "task_started", { agentId: "agent-1", taskId: "task-1" }),
      entry(2, "action_selected", {
        actionId: approvalAction.id,
        actionType: approvalAction.type,
        action: approvalAction
      }),
      entry(3, "policy_decision", {
        actionId: approvalAction.id,
        decision: "require_approval",
        reason: "tool_requires_approval",
        sources: ["policy"],
        approvalRequest: {
          id: "approval-action-email",
          action: approvalAction,
          reason: "tool_requires_approval",
          createdAt: "2026-05-28T00:00:01.000Z"
        }
      })
    ]);

    expect(waiting.status).toBe("waiting_for_approval");
    expect(waiting.pendingApproval).toMatchObject({
      id: "approval-action-email",
      action: approvalAction
    });

    const completed = replayAgentStateFromLog([
      entry(1, "task_started", { agentId: "agent-1", taskId: "task-1" }),
      entry(2, "action_selected", {
        actionId: "final-1",
        actionType: "final_answer",
        action: {
          id: "final-1",
          type: "final_answer",
          content: "done",
          createdAt: "2026-05-28T00:00:01.000Z"
        }
      }),
      entry(3, "task_completed", { output: "done" })
    ]);

    expect(completed.status).toBe("completed");
    expect(completed.actions).toHaveLength(1);
  });

  it("rejects logs that cannot establish the run identity", () => {
    expect(() => replayAgentStateFromLog([])).toThrow("execution_log_empty");
    expect(() => replayAgentStateFromLog([entry(1, "context_built", { step: 0 })])).toThrow(
      "task_started_not_found"
    );
    expect(() =>
      replayAgentStateFromLog([entry(1, "task_started", { agentId: "agent-1" })])
    ).toThrow("task_started_identity_missing");
  });

  it("ignores malformed payloads and handles approval/request/failure branches", () => {
    const logs: ExecutionLogEntry[] = [
      entry(1, "task_started", { agentId: "agent-1", taskId: "task-1" }),
      entry(2, "action_selected", { action: { id: "ask-1" } }),
      entry(3, "action_selected", {
        action: {
          id: "ask-1",
          type: "ask_user",
          question: "Need input?",
          createdAt: "2026-05-28T00:00:03.000Z"
        }
      }),
      entry(4, "approval_requested", { approvalRequest: { id: "bad" } }),
      entry(5, "approval_requested", {
        approvalRequest: {
          id: "approval-1",
          action: {
            id: "action-1",
            type: "tool_call",
            toolName: "write",
            arguments: {},
            createdAt: "2026-05-28T00:00:05.000Z"
          },
          reason: "review",
          createdAt: "2026-05-28T00:00:05.000Z"
        }
      }),
      entry(6, "approval_resolved", { decision: "rejected" }),
      entry(7, "observation_recorded", { observation: { id: "bad" } }),
      entry(8, "observation_recorded", {
        observation: {
          id: "observation-1",
          actionId: "action-1",
          success: false,
          error: "failed",
          startedAt: "2026-05-28T00:00:08.000Z",
          completedAt: "2026-05-28T00:00:09.000Z"
        }
      }),
      entry(9, "task_failed", { error: "failed" })
    ];

    const state = replayAgentStateFromLog(logs, { variables: { preserved: true } });

    expect(state.status).toBe("failed");
    expect(state.pendingApproval).toBeUndefined();
    expect(state.actions).toHaveLength(1);
    expect(state.observations).toHaveLength(1);
    expect(state.failureCount).toBe(1);
    expect(state.variables).toEqual({ preserved: true });
  });

  it("handles approved approvals, stopped runs, duplicate observations, and compact fallbacks", () => {
    const obs = {
      id: "observation-1",
      actionId: "action-1",
      success: true,
      startedAt: "2026-05-28T00:00:03.000Z",
      completedAt: "2026-05-28T00:00:04.000Z"
    };
    const state = replayAgentStateFromLog([
      entry(1, "task_started", { agentId: "agent-1", taskId: "task-1" }),
      entry(2, "approval_resolved", { decision: "approved" }),
      entry(3, "observation_recorded", { observation: obs }),
      entry(4, "observation_recorded", { observation: obs }),
      entry(5, "compact_boundary", { boundary: "not-object" }),
      entry(6, "task_stopped", { reason: "user" })
    ]);

    expect(state.status).toBe("stopped");
    expect(state.step).toBe(1);
    expect(state.toolCallCount).toBe(1);
    expect(state.variables.compactedContext).toEqual({
      summary: "",
      boundary: {}
    });
  });

  it("replays subagent observations as steps without counting them as tool calls", () => {
    const spawnAction: Action = {
      id: "spawn-1",
      type: "spawn_subagent",
      subagent: {
        id: "agent-child",
        name: "Child",
        role: "worker",
        goal: "do child work",
        instructions: "finish",
        tools: [],
        maxSteps: 1
      },
      task: {
        input: "child task"
      },
      budget: {
        maxSteps: 1,
        maxChildRuns: 1,
        maxConcurrentChildRuns: 1,
        maxDepth: 1
      },
      joinStrategy: "wait",
      createdAt: "2026-05-28T00:00:01.000Z"
    };
    const delegationObservation: Observation = {
      id: "observation-subagent-1",
      actionId: "spawn-1",
      success: true,
      result: { status: "completed", output: "child result" },
      startedAt: "2026-05-28T00:00:02.000Z",
      completedAt: "2026-05-28T00:00:03.000Z",
      metadata: {
        delegation: {
          childRunId: "run-child"
        }
      }
    };

    const state = replayAgentStateFromLog([
      entry(1, "task_started", { agentId: "agent-1", taskId: "task-1" }),
      entry(2, "action_selected", {
        actionId: spawnAction.id,
        actionType: spawnAction.type,
        action: spawnAction
      }),
      entry(3, "observation_recorded", {
        actionId: spawnAction.id,
        observationId: delegationObservation.id,
        success: true,
        observation: delegationObservation
      })
    ]);

    expect(state.step).toBe(1);
    expect(state.toolCallCount).toBe(0);
    expect(state.actions).toEqual([spawnAction]);
    expect(state.observations).toEqual([delegationObservation]);
  });
});

function entry(
  sequence: number,
  type: ExecutionLogEntry["type"],
  payload: ExecutionLogEntry["payload"]
): ExecutionLogEntry {
  return {
    schemaVersion: AGENT_KERNEL_SCHEMA_VERSION,
    id: `event-${sequence}`,
    runId: "run-1",
    sequence,
    type,
    timestamp: `2026-05-28T00:00:0${sequence}.000Z`,
    payload,
    traceId: "trace-1",
    principalId: "user-1",
    tenantId: "tenant-1",
    workspaceId: "workspace-1"
  };
}
