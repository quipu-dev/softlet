import { describe, expect, it } from "vitest";
import { BasicPolicy, type Action } from "./index.js";

const NOW = "2026-05-28T00:00:00.000Z";

function toolCallAction(toolName: string): Action {
  return {
    id: `call-${toolName}`,
    type: "tool_call",
    toolName,
    arguments: {},
    createdAt: NOW
  };
}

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

describe("BasicPolicy", () => {
  it("is available from the public module export at runtime", () => {
    expect(BasicPolicy).toBeTypeOf("function");
  });

  it("allows configured tools", async () => {
    const policy = new BasicPolicy({ maxSteps: 3, allowedTools: ["search"] });
    const decision = await policy.validate({
      action: {
        id: "action-1",
        type: "tool_call",
        toolName: "search",
        arguments: {},
        createdAt: "2026-05-28T00:00:00.000Z"
      },
      state
    });
    expect(decision.decision).toBe("allow");
  });

  it("denies unconfigured tools", async () => {
    const policy = new BasicPolicy({ maxSteps: 3, allowedTools: ["search"] });
    const decision = await policy.validate({
      action: {
        id: "action-1",
        type: "tool_call",
        toolName: "delete_file",
        arguments: {},
        createdAt: "2026-05-28T00:00:00.000Z"
      },
      state
    });
    expect(decision).toMatchObject({
      decision: "deny",
      violations: ["tool_not_allowed"]
    });
  });

  it("stops when the step budget is reached", async () => {
    const policy = new BasicPolicy({ maxSteps: 3, allowedTools: ["search"] });
    const decision = await policy.validate({
      action: {
        id: "action-1",
        type: "tool_call",
        toolName: "search",
        arguments: {},
        createdAt: "2026-05-28T00:00:00.000Z"
      },
      state: { ...state, step: 3 }
    });
    expect(decision).toEqual({
      decision: "stop",
      reason: "max_steps_reached",
      sources: ["budget"]
    });
  });

  it("stops when the failure budget is reached", async () => {
    const policy = new BasicPolicy({
      maxSteps: 3,
      maxFailures: 2,
      allowedTools: ["search"]
    });
    const decision = await policy.validate({
      action: {
        id: "action-1",
        type: "tool_call",
        toolName: "search",
        arguments: {},
        createdAt: "2026-05-28T00:00:00.000Z"
      },
      state: { ...state, failureCount: 2 }
    });
    expect(decision).toEqual({
      decision: "stop",
      reason: "max_failures_reached",
      sources: ["budget"]
    });
  });

  it("does not stop on failures when maxFailures is omitted", async () => {
    const policy = new BasicPolicy({ maxSteps: 3, allowedTools: ["search"] });
    const decision = await policy.validate({
      action: toolCallAction("search"),
      state: { ...state, failureCount: 100 }
    });
    expect(decision).toMatchObject({ decision: "allow", reason: "tool_allowed" });
  });

  it("allows non-tool actions", async () => {
    const policy = new BasicPolicy({ maxSteps: 3, allowedTools: ["search"] });
    const decision = await policy.validate({
      action: {
        id: "action-1",
        type: "final_answer",
        content: "Done",
        createdAt: "2026-05-28T00:00:00.000Z"
      },
      state
    });
    expect(decision).toMatchObject({
      decision: "allow",
      reason: "non_tool_action"
    });
  });

  it("allows final answers after the step budget is reached", async () => {
    const policy = new BasicPolicy({ maxSteps: 3, allowedTools: ["search"] });
    const decision = await policy.validate({
      action: {
        id: "action-1",
        type: "final_answer",
        content: "Done",
        createdAt: "2026-05-28T00:00:00.000Z"
      },
      state: { ...state, step: 3 }
    });
    expect(decision).toMatchObject({
      decision: "allow",
      reason: "non_tool_action"
    });
  });

  it("denies repeated failed tool calls above the repeatedActionThreshold", async () => {
    const policy = new BasicPolicy({
      maxSteps: 10,
      allowedTools: ["search"],
      repeatedActionThreshold: 2
    });

    const failedAction = {
      id: "action-1",
      type: "tool_call" as const,
      toolName: "search",
      arguments: { query: "foo" },
      createdAt: "2026-05-28T00:00:00.000Z"
    };
    const failedObservation = {
      id: "obs-1",
      actionId: "action-1",
      success: false,
      startedAt: "2026-05-28T00:00:00.000Z",
      completedAt: "2026-05-28T00:00:00.000Z"
    };

    const secondFailedAction = {
      id: "action-2",
      type: "tool_call" as const,
      toolName: "search",
      arguments: { query: "foo" },
      createdAt: "2026-05-28T00:00:00.000Z"
    };
    const secondFailedObservation = {
      id: "obs-2",
      actionId: "action-2",
      success: false,
      startedAt: "2026-05-28T00:00:00.000Z",
      completedAt: "2026-05-28T00:00:00.000Z"
    };

    const stateWithTwoIdenticalFailures = {
      ...state,
      actions: [failedAction, secondFailedAction],
      observations: [failedObservation, secondFailedObservation]
    };

    // Same tool + same args repeated twice with failures → deny
    await expect(
      policy.validate({
        action: {
          id: "action-3",
          type: "tool_call",
          toolName: "search",
          arguments: { query: "foo" },
          createdAt: "2026-05-28T00:00:00.000Z"
        },
        state: stateWithTwoIdenticalFailures
      })
    ).resolves.toMatchObject({
      decision: "deny",
      reason: "repeated_failed_action",
      violations: ["repeated_failed_action"]
    });

    // Different args → allow (not a stall)
    await expect(
      policy.validate({
        action: {
          id: "action-4",
          type: "tool_call",
          toolName: "search",
          arguments: { query: "bar" },
          createdAt: "2026-05-28T00:00:00.000Z"
        },
        state: stateWithTwoIdenticalFailures
      })
    ).resolves.toMatchObject({
      decision: "allow"
    });

    // Different tool → deny with tool_not_allowed (not stall for this tool)
    await expect(
      policy.validate({
        action: {
          id: "action-5",
          type: "tool_call",
          toolName: "read_file",
          arguments: { query: "foo" },
          createdAt: "2026-05-28T00:00:00.000Z"
        },
        state: stateWithTwoIdenticalFailures
      })
    ).resolves.toMatchObject({
      decision: "deny",
      violations: ["tool_not_allowed"]
    });
  });
});
