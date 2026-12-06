import { describe, expect, it } from "vitest";
import {
  BasicPolicy,
  PermissionPolicy,
  PolicyPipeline,
  createRuleBasedRiskClassifier,
  type Action,
  type RiskVerdict
} from "../index.js";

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

  it("requires approval for configured tools", async () => {
    const policy = new BasicPolicy({
      maxSteps: 3,
      allowedTools: ["send_email"],
      requireApprovalForTools: ["send_email"]
    });
    const decision = await policy.validate({
      action: {
        id: "action-1",
        type: "tool_call",
        toolName: "send_email",
        arguments: {},
        createdAt: "2026-05-28T00:00:00.000Z"
      },
      state
    });
    expect(decision.decision).toBe("require_approval");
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

  it("governs subagent delegation budgets and inherited tools", async () => {
    const policy = new BasicPolicy({
      maxSteps: 3,
      allowedTools: ["read_file"],
      maxChildRuns: 1,
      maxDelegationDepth: 1
    });

    await expect(
      policy.validate({
        action: spawnSubagentAction("action-1", ["read_file"]),
        state
      })
    ).resolves.toMatchObject({
      decision: "allow",
      reason: "delegation_allowed"
    });

    await expect(
      policy.validate({
        action: spawnSubagentAction("action-2", ["write_file"]),
        state
      })
    ).resolves.toMatchObject({
      decision: "deny",
      reason: "delegation_tool_not_allowed",
      violations: ["delegation_tool_not_allowed:write_file"]
    });

    await expect(
      policy.validate({
        action: spawnSubagentAction("action-3", ["read_file"]),
        state: {
          ...state,
          actions: [spawnSubagentAction("previous", ["read_file"])]
        }
      })
    ).resolves.toMatchObject({
      decision: "deny",
      reason: "max_child_runs_reached",
      violations: ["max_child_runs_reached"]
    });

    await expect(
      policy.validate({
        action: spawnSubagentAction("action-4", ["read_file"]),
        state: {
          ...state,
          variables: {
            delegation: {
              depth: 1
            }
          }
        }
      })
    ).resolves.toMatchObject({
      decision: "deny",
      reason: "max_delegation_depth_reached",
      violations: ["max_delegation_depth_reached"]
    });
  });

  it("applies step, failure, approval, and non-spawn delegation policy branches", async () => {
    await expect(
      new BasicPolicy({
        maxSteps: 1,
        allowedTools: ["read_file"],
        maxChildRuns: 2
      }).validate({
        action: spawnSubagentAction("step-limited", ["read_file"]),
        state: { ...state, step: 1 }
      })
    ).resolves.toMatchObject({
      decision: "stop",
      reason: "max_steps_reached"
    });

    await expect(
      new BasicPolicy({
        maxSteps: 3,
        maxFailures: 1,
        allowedTools: ["read_file"],
        maxChildRuns: 2
      }).validate({
        action: spawnSubagentAction("failure-limited", ["read_file"]),
        state: { ...state, failureCount: 1 }
      })
    ).resolves.toMatchObject({
      decision: "stop",
      reason: "max_failures_reached"
    });

    await expect(
      new BasicPolicy({
        maxSteps: 3,
        allowedTools: ["read_file"],
        maxChildRuns: 2,
        requireApprovalForDelegation: true
      }).validate({
        action: spawnSubagentAction("approval", ["read_file"]),
        state
      })
    ).resolves.toMatchObject({
      decision: "require_approval",
      reason: "delegation_requires_approval"
    });

    await expect(
      new BasicPolicy({
        maxSteps: 3,
        allowedTools: ["read_file"]
      }).validate({
        action: {
          id: "join-1",
          type: "join_subagent",
          subtaskId: "spawn-1",
          createdAt: "2026-05-28T00:00:00.000Z"
        },
        state
      })
    ).resolves.toMatchObject({
      decision: "allow",
      reason: "delegation_allowed"
    });

    await expect(
      new BasicPolicy({
        maxSteps: 3,
        allowedTools: ["read_file"],
        maxDelegationDepth: 2
      }).validate({
        action: spawnSubagentAction("nested-depth", ["read_file"]),
        state: {
          ...state,
          variables: {
            delegationDepth: 2
          }
        }
      })
    ).resolves.toMatchObject({
      decision: "deny",
      reason: "max_delegation_depth_reached"
    });
  });
});

function spawnSubagentAction(id: string, tools: string[]) {
  return {
    id,
    type: "spawn_subagent" as const,
    subagent: {
      id: `${id}-agent`,
      name: "Child Agent",
      role: "worker",
      goal: "complete child task",
      instructions: "finish",
      tools,
      maxSteps: 2
    },
    task: {
      input: "child task"
    },
    budget: {
      maxSteps: 2,
      maxChildRuns: 1,
      maxConcurrentChildRuns: 1,
      maxDepth: 1
    },
    joinStrategy: "wait" as const,
    createdAt: "2026-05-28T00:00:00.000Z"
  };
}

describe("PolicyPipeline", () => {
  const action = {
    id: "action-1",
    type: "tool_call" as const,
    toolName: "send_email",
    arguments: {},
    createdAt: "2026-05-28T00:00:00.000Z"
  };

  it("applies stop, deny, approval, and allow precedence deterministically", async () => {
    const approval = {
      decision: "require_approval" as const,
      reason: "human_review",
      sources: ["classifier"],
      approvalRequest: {
        id: "approval-1",
        action,
        reason: "human_review",
        createdAt: action.createdAt
      }
    };
    const pipeline = new PolicyPipeline({
      rules: [
        {
          name: "hook-allow",
          evaluate: async () => ({
            decision: "allow" as const,
            reason: "hook_allow",
            sources: ["hook"]
          })
        },
        {
          name: "classifier-approval",
          evaluate: async () => approval
        },
        {
          name: "static-deny",
          evaluate: async () => ({
            decision: "deny" as const,
            reason: "explicit_deny",
            sources: ["policy"],
            violations: ["explicit_deny"]
          })
        }
      ]
    });

    await expect(pipeline.validate({ action, state })).resolves.toMatchObject({
      decision: "deny",
      reason: "explicit_deny",
      sources: ["policy"]
    });
  });

  it("lets approval override allow when there is no deny", async () => {
    const pipeline = new PolicyPipeline({
      rules: [
        {
          name: "hook-allow",
          evaluate: async () => ({
            decision: "allow" as const,
            reason: "hook_allow",
            sources: ["hook"]
          })
        },
        {
          name: "ask-rule",
          evaluate: async () => ({
            decision: "require_approval" as const,
            reason: "approval_required",
            sources: ["policy"],
            approvalRequest: {
              id: "approval-1",
              action,
              reason: "approval_required",
              createdAt: action.createdAt
            }
          })
        }
      ]
    });

    await expect(pipeline.validate({ action, state })).resolves.toMatchObject({
      decision: "require_approval",
      reason: "approval_required"
    });
  });

  it("uses stop decisions before tool allow decisions and fails closed with no matches", async () => {
    const stopPipeline = new PolicyPipeline({
      rules: [
        {
          name: "allow",
          evaluate: async () => ({
            decision: "allow" as const,
            reason: "tool_allowed",
            sources: ["policy"]
          })
        },
        {
          name: "budget",
          evaluate: async () => ({
            decision: "stop" as const,
            reason: "max_steps_reached",
            sources: ["budget"]
          })
        }
      ]
    });
    await expect(stopPipeline.validate({ action, state })).resolves.toMatchObject({
      decision: "stop",
      reason: "max_steps_reached",
      sources: ["budget"]
    });

    await expect(
      new PolicyPipeline({ rules: [] }).validate({ action, state })
    ).resolves.toMatchObject({
      decision: "deny",
      reason: "no_policy_rule_matched",
      violations: ["no_policy_rule_matched"]
    });
  });

  it("preserves selected rule, mode, hook, and classifier provenance", async () => {
    const pipeline = new PolicyPipeline({
      mode: "autonomous",
      rules: [
        {
          name: "pre-tool-hook",
          stage: "hook",
          evaluate: async () => ({
            decision: "allow" as const,
            reason: "hook_allowed",
            sources: ["hook"]
          })
        },
        {
          name: "risk-classifier",
          stage: "classifier",
          evaluate: async () => ({
            decision: "require_approval" as const,
            reason: "classifier_flagged_write",
            sources: ["classifier"],
            approvalRequest: {
              id: "approval-1",
              action,
              reason: "classifier_flagged_write",
              createdAt: action.createdAt
            }
          })
        }
      ]
    });

    await expect(pipeline.validate({ action, state })).resolves.toMatchObject({
      decision: "require_approval",
      metadata: {
        policy: {
          mode: "autonomous",
          selectedRule: "risk-classifier",
          selectedStage: "classifier",
          matchedRules: [
            {
              name: "pre-tool-hook",
              stage: "hook",
              decision: "allow"
            },
            {
              name: "risk-classifier",
              stage: "classifier",
              decision: "require_approval"
            }
          ]
        }
      }
    });
  });
});

describe("PermissionPolicy unattended auto-governance (Module B)", () => {
  const writeAction = toolCallAction("send_email");

  function classifierReturning(verdict: RiskVerdict | undefined) {
    return () => verdict;
  }

  it("auto mode: riskClassifier 'allow' auto-approves a write tool, attributed to the classifier", async () => {
    const decision = await new PermissionPolicy({
      mode: "auto",
      maxSteps: 10,
      allowedTools: ["send_email"],
      riskClassifier: classifierReturning("allow")
    }).validate({ action: writeAction, state });

    expect(decision.decision).toBe("allow");
    expect(decision.sources).toContain("classifier");
  });

  it("auto mode: riskClassifier 'deny' denies the tool", async () => {
    const decision = await new PermissionPolicy({
      mode: "auto",
      maxSteps: 10,
      allowedTools: ["send_email"],
      riskClassifier: classifierReturning("deny")
    }).validate({ action: writeAction, state });

    expect(decision.decision).toBe("deny");
    expect(decision.reason).toBe("classifier_denied");
  });

  it("auto mode: riskClassifier 'escalate' falls back to human approval when a prompt is available", async () => {
    const decision = await new PermissionPolicy({
      mode: "auto",
      maxSteps: 10,
      allowedTools: ["send_email"],
      promptAvailable: true,
      riskClassifier: classifierReturning("escalate")
    }).validate({ action: writeAction, state });

    expect(decision.decision).toBe("require_approval");
    expect(decision.reason).toBe("risk_escalated");
  });

  it("auto mode: riskClassifier 'escalate' denies when no human prompt is available (unattended)", async () => {
    const decision = await new PermissionPolicy({
      mode: "auto",
      maxSteps: 10,
      allowedTools: ["send_email"],
      promptAvailable: false,
      riskClassifier: classifierReturning("escalate")
    }).validate({ action: writeAction, state });

    expect(decision.decision).toBe("deny");
    expect(decision.reason).toBe("approval_prompt_unavailable");
  });

  it("headless mode: riskClassifier 'allow' can auto-approve a write tool", async () => {
    const decision = await new PermissionPolicy({
      mode: "headless",
      maxSteps: 10,
      allowedTools: ["send_email"],
      riskClassifier: classifierReturning("allow")
    }).validate({ action: writeAction, state });

    expect(decision.decision).toBe("allow");
    expect(decision.sources).toContain("classifier");
  });

  it("headless mode: without a riskClassifier, write tools remain denied (guardrail preserved)", async () => {
    const decision = await new PermissionPolicy({
      mode: "headless",
      maxSteps: 10,
      allowedTools: ["send_email"]
    }).validate({ action: writeAction, state });

    expect(decision.decision).toBe("deny");
    expect(decision.reason).toBe("headless_write_denied");
  });

  it("destructive bypass-immune tools always require human approval even when the classifier allows", async () => {
    const decision = await new PermissionPolicy({
      mode: "auto",
      maxSteps: 10,
      allowedTools: ["send_email"],
      bypassImmuneApprovalTools: ["send_email"],
      riskClassifier: classifierReturning("allow")
    }).validate({ action: writeAction, state });

    expect(decision.decision).toBe("require_approval");
    expect(decision.reason).toBe("bypass_immune_safety_approval");
  });

  it("auto mode: when the classifier abstains (undefined), it falls back to prompt-or-deny", async () => {
    const decision = await new PermissionPolicy({
      mode: "auto",
      maxSteps: 10,
      allowedTools: ["send_email"],
      promptAvailable: false,
      riskClassifier: classifierReturning(undefined)
    }).validate({ action: writeAction, state });

    expect(decision.decision).toBe("deny");
    expect(decision.reason).toBe("approval_prompt_unavailable");
  });

  describe("createRuleBasedRiskClassifier reference implementation", () => {
    const classifier = createRuleBasedRiskClassifier({
      allowTools: ["echo"],
      denyTools: ["rm_rf"],
      escalateTools: ["send_email"]
    });

    it("routes tools to their configured verdict", () => {
      expect(classifier({ action: toolCallAction("echo"), state })).toBe("allow");
      expect(classifier({ action: toolCallAction("rm_rf"), state })).toBe("deny");
      expect(classifier({ action: toolCallAction("send_email"), state })).toBe("escalate");
    });

    it("returns undefined for unlisted tools (so the policy applies its fallback)", () => {
      expect(classifier({ action: toolCallAction("unknown"), state })).toBeUndefined();
    });

    it("honours a configured default verdict for unlisted tools", () => {
      const withDefault = createRuleBasedRiskClassifier({
        allowTools: ["echo"],
        default: "escalate"
      });
      expect(withDefault({ action: toolCallAction("anything"), state })).toBe("escalate");
    });

    it("returns undefined for non-tool actions", () => {
      const finalAnswer: Action = {
        id: "fa",
        type: "final_answer",
        content: "done",
        createdAt: NOW
      };
      expect(classifier({ action: finalAnswer, state })).toBeUndefined();
    });
  });
});

describe("PermissionPolicy mode matrix", () => {
  const readAction = {
    id: "action-read",
    type: "tool_call" as const,
    toolName: "read_file",
    arguments: {},
    createdAt: "2026-05-28T00:00:00.000Z"
  };
  const writeAction = {
    id: "action-write",
    type: "tool_call" as const,
    toolName: "write_file",
    arguments: {},
    createdAt: "2026-05-28T00:00:00.000Z"
  };

  it("enforces deny, ask, headless, allow, and prompt unavailable modes", async () => {
    await expect(
      new PermissionPolicy({
        mode: "deny",
        maxSteps: 3,
        allowedTools: ["read_file"]
      }).validate({ action: readAction, state })
    ).resolves.toMatchObject({
      decision: "deny",
      reason: "mode_denies_tools"
    });

    await expect(
      new PermissionPolicy({
        mode: "ask",
        maxSteps: 3,
        allowedTools: ["write_file"]
      }).validate({ action: writeAction, state })
    ).resolves.toMatchObject({
      decision: "require_approval",
      reason: "mode_requires_approval"
    });

    await expect(
      new PermissionPolicy({
        mode: "ask",
        promptAvailable: false,
        maxSteps: 3,
        allowedTools: ["write_file"]
      }).validate({ action: writeAction, state })
    ).resolves.toMatchObject({
      decision: "deny",
      reason: "approval_prompt_unavailable",
      violations: ["approval_prompt_unavailable"]
    });

    await expect(
      new PermissionPolicy({
        mode: "headless",
        maxSteps: 3,
        allowedTools: ["read_file", "write_file"],
        readOnlyTools: ["read_file"]
      }).validate({ action: readAction, state })
    ).resolves.toMatchObject({
      decision: "allow",
      reason: "headless_read_allowed"
    });

    await expect(
      new PermissionPolicy({
        mode: "headless",
        maxSteps: 3,
        allowedTools: ["read_file", "write_file"],
        readOnlyTools: ["read_file"]
      }).validate({ action: writeAction, state })
    ).resolves.toMatchObject({
      decision: "deny",
      reason: "headless_write_denied"
    });

    await expect(
      new PermissionPolicy({
        mode: "allow",
        maxSteps: 3,
        allowedTools: ["write_file"]
      }).validate({ action: writeAction, state })
    ).resolves.toMatchObject({
      decision: "allow",
      reason: "mode_allows_tool"
    });
  });

  it("uses auto mode classifier decisions and falls back to approval for writes", async () => {
    await expect(
      new PermissionPolicy({
        mode: "auto",
        maxSteps: 3,
        allowedTools: ["read_file", "write_file"],
        readOnlyTools: ["read_file"]
      }).validate({ action: readAction, state })
    ).resolves.toMatchObject({
      decision: "allow",
      reason: "auto_read_allowed"
    });

    await expect(
      new PermissionPolicy({
        mode: "auto",
        maxSteps: 3,
        allowedTools: ["write_file"],
        classifier: async () => ({
          decision: "deny",
          reason: "classifier_blocked",
          sources: ["classifier"],
          violations: ["classifier_blocked"]
        })
      }).validate({ action: writeAction, state })
    ).resolves.toMatchObject({
      decision: "deny",
      reason: "classifier_blocked",
      sources: ["classifier"]
    });

    await expect(
      new PermissionPolicy({
        mode: "auto",
        maxSteps: 3,
        allowedTools: ["write_file"]
      }).validate({ action: writeAction, state })
    ).resolves.toMatchObject({
      decision: "require_approval",
      reason: "auto_write_requires_approval"
    });
  });

  it("keeps bypass-immune safety approval above allow mode", async () => {
    await expect(
      new PermissionPolicy({
        mode: "allow",
        maxSteps: 3,
        allowedTools: ["write_file"],
        bypassImmuneApprovalTools: ["write_file"]
      }).validate({ action: writeAction, state })
    ).resolves.toMatchObject({
      decision: "require_approval",
      reason: "bypass_immune_safety_approval",
      sources: ["safety"]
    });
  });

  it("covers default mode, explicit denied tools, failure budgets, and unknown mode fallback", async () => {
    await expect(
      new PermissionPolicy({
        mode: "default",
        maxSteps: 3,
        allowedTools: ["write_file"]
      }).validate({ action: writeAction, state })
    ).resolves.toMatchObject({
      decision: "allow",
      reason: "tool_allowed",
      metadata: { policy: { mode: "default" } }
    });

    await expect(
      new PermissionPolicy({
        mode: "allow",
        maxSteps: 3,
        allowedTools: ["write_file"],
        deniedTools: ["write_file"]
      }).validate({ action: writeAction, state })
    ).resolves.toMatchObject({
      decision: "deny",
      reason: "tool_explicitly_denied"
    });

    await expect(
      new PermissionPolicy({
        mode: "allow",
        maxSteps: 3,
        maxFailures: 1,
        allowedTools: ["write_file"]
      }).validate({ action: writeAction, state: { ...state, failureCount: 1 } })
    ).resolves.toMatchObject({
      decision: "stop",
      reason: "max_failures_reached"
    });

    await expect(
      new PermissionPolicy({
        mode: "not-real" as "default",
        maxSteps: 3,
        allowedTools: ["write_file"]
      }).validate({ action: writeAction, state })
    ).resolves.toMatchObject({
      decision: "allow",
      reason: "tool_allowed",
      metadata: { policy: { mode: "default" } }
    });
  });

  it("denies configured approval tools when no prompt is available", async () => {
    await expect(
      new PermissionPolicy({
        mode: "allow",
        promptAvailable: false,
        maxSteps: 3,
        allowedTools: ["write_file"],
        requireApprovalForTools: ["write_file"]
      }).validate({ action: writeAction, state })
    ).resolves.toMatchObject({
      decision: "deny",
      reason: "approval_prompt_unavailable"
    });
  });

  it("allows non-step actions without consuming permission budgets", async () => {
    await expect(
      new PermissionPolicy({
        mode: "default",
        maxSteps: 0,
        allowedTools: []
      }).validate({
        action: {
          id: "final-1",
          type: "final_answer",
          content: "done",
          createdAt: "2026-05-28T00:00:00.000Z"
        },
        state: { ...state, step: 99 }
      })
    ).resolves.toMatchObject({
      decision: "allow",
      reason: "non_tool_action"
    });
  });

  it("governs spawn_subagent delegation budgets and tools via PermissionPolicy", async () => {
    const spawnAction = {
      id: "spawn-1",
      type: "spawn_subagent" as const,
      subagent: {
        id: "child-agent",
        name: "Child",
        role: "worker",
        goal: "run",
        instructions: "finish",
        tools: ["read_file"],
        maxSteps: 2
      },
      task: { input: "child task" },
      budget: { maxSteps: 2, maxChildRuns: 1, maxConcurrentChildRuns: 1, maxDepth: 1 },
      joinStrategy: "wait" as const,
      createdAt: "2026-05-28T00:00:00.000Z"
    };

    // maxChildRuns cap must be enforced
    await expect(
      new PermissionPolicy({
        maxSteps: 10,
        allowedTools: ["read_file"],
        maxChildRuns: 1
      }).validate({
        action: spawnAction,
        state: {
          ...state,
          actions: [{ ...spawnAction, id: "previous-spawn" }]
        }
      })
    ).resolves.toMatchObject({
      decision: "deny",
      reason: "max_child_runs_reached"
    });

    // maxDelegationDepth cap must be enforced
    await expect(
      new PermissionPolicy({
        maxSteps: 10,
        allowedTools: ["read_file"],
        maxDelegationDepth: 1
      }).validate({
        action: spawnAction,
        state: {
          ...state,
          variables: { delegation: { depth: 1 } }
        }
      })
    ).resolves.toMatchObject({
      decision: "deny",
      reason: "max_delegation_depth_reached"
    });

    // requireApprovalForDelegation must be enforced
    await expect(
      new PermissionPolicy({
        maxSteps: 10,
        allowedTools: ["read_file"],
        requireApprovalForDelegation: true
      }).validate({ action: spawnAction, state })
    ).resolves.toMatchObject({
      decision: "require_approval",
      reason: "delegation_requires_approval"
    });

    // tool inheritance violation must be enforced
    await expect(
      new PermissionPolicy({
        maxSteps: 10,
        allowedTools: ["read_file"]
      }).validate({
        action: { ...spawnAction, subagent: { ...spawnAction.subagent, tools: ["write_file"] } },
        state
      })
    ).resolves.toMatchObject({
      decision: "deny",
      reason: "delegation_tool_not_allowed"
    });
  });
});

describe("legacy delegate action is denied (not silently allowed)", () => {
  const delegateAction: Action = {
    id: "d1",
    type: "delegate",
    targetAgentId: "agent-2",
    taskInput: "do it",
    createdAt: NOW
  };

  it("BasicPolicy denies delegate", async () => {
    const decision = await new BasicPolicy({ maxSteps: 5, allowedTools: [] }).validate({
      action: delegateAction,
      state
    });
    expect(decision).toMatchObject({ decision: "deny", reason: "delegate_not_supported" });
  });

  it("PermissionPolicy denies delegate", async () => {
    const decision = await new PermissionPolicy({
      mode: "default",
      maxSteps: 5,
      allowedTools: []
    }).validate({
      action: delegateAction,
      state
    });
    expect(decision).toMatchObject({ decision: "deny", reason: "delegate_not_supported" });
  });
});
