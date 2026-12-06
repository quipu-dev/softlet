import { describe, expect, it } from "vitest";
import {
  AgentEngine,
  BasicPolicy,
  FakePlanner,
  InMemoryApprovalStore,
  InMemoryCapabilityRegistry,
  InMemoryObserver,
  InMemoryStateStore,
  PolicyPipeline,
  RuleBasedPlanner,
  ToolRegistry,
  createAgentEngine,
  createIncrementingIdGenerator,
  type Action,
  type Agent,
  type AgentContext,
  type AgentEvent,
  type AgentKernelError,
  type AgentResult,
  type AgentState,
  type Clock,
  type DelegationManager,
  type HostContext,
  type IdGenerator,
  type JsonObject,
  type MemoryManager,
  type Observation,
  type Observer,
  type Planner,
  type PlannerChunk,
  type PolicyDecision,
  type PolicyManager,
  type RuntimeControl,
  type StateStore,
  type Task,
  type CapabilityDescriptor,
  type ThoughtAction,
  type ToolDefinition
} from "../index.js";

const NOW = "2026-05-28T00:00:00.000Z";

type StepCompletedResult = {
  status: "step_completed";
  state: AgentState;
};

type StepResult = AgentResult | StepCompletedResult;

class RecordingPlanner implements Planner {
  readonly contexts: AgentContext[] = [];
  readonly #actions: Action[];

  constructor(actions: Action[]) {
    this.#actions = actions.map((action) => structuredClone(action));
  }

  async plan(context: AgentContext): Promise<Action> {
    this.contexts.push(structuredClone(context));
    const action = this.#actions.shift();
    if (!action) {
      throw new Error("planner exhausted");
    }

    return structuredClone(action);
  }
}

function fixedClock(): Clock {
  return {
    now: () => NOW
  };
}

function baseAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent-1",
    name: "Agent",
    role: "tester",
    goal: "complete task",
    instructions: "Use tools when needed, then answer.",
    tools: ["echo", "send_email"],
    maxSteps: 5,
    ...overrides
  };
}

function baseTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-1",
    input: "hello",
    ...overrides
  };
}

function baseHost(overrides: Partial<HostContext> = {}): HostContext {
  return {
    tenantId: "tenant-1",
    principal: {
      id: "user-1",
      type: "user",
      tenantId: "tenant-1"
    },
    effectiveScopes: ["tool.read", "tool.write"],
    traceId: "trace-1",
    ...overrides
  };
}

function finalAnswerAction(id: string, content: string): Action {
  return {
    id,
    type: "final_answer",
    content,
    createdAt: NOW
  };
}

function toolCallAction(
  id: string,
  toolName = "echo",
  args: JsonObject = { text: "hello" }
): Action {
  return {
    id,
    type: "tool_call",
    toolName,
    arguments: args,
    createdAt: NOW
  };
}

function askUserAction(id: string, question: string): Action {
  return {
    id,
    type: "ask_user",
    question,
    createdAt: NOW
  };
}

function delegateAction(id: string): Action {
  return {
    id,
    type: "delegate",
    targetAgentId: "agent-2",
    taskInput: "delegate this",
    createdAt: NOW
  };
}

function spawnSubagentAction(id: string): Action {
  return {
    id,
    type: "spawn_subagent",
    reason: "split research",
    subagent: {
      id: "agent-child",
      name: "Child Agent",
      role: "researcher",
      goal: "research the delegated task",
      instructions: "Return concise findings.",
      tools: ["echo"],
      maxSteps: 2
    },
    task: {
      input: "research this",
      expectedOutputShape: { type: "object" }
    },
    budget: {
      maxSteps: 2,
      maxChildRuns: 1,
      maxConcurrentChildRuns: 1,
      maxDepth: 1
    },
    joinStrategy: "wait",
    createdAt: NOW
  };
}

function registerEchoTool(registry: ToolRegistry, onExecute?: () => void): void {
  const tool: ToolDefinition = {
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
      onExecute?.();
      return { echoed: args.text as string };
    }
  };

  registry.register(tool);
}

function registerEmailTool(registry: ToolRegistry, onExecute: () => void): void {
  registry.register({
    name: "send_email",
    description: "Send email",
    inputSchema: {
      type: "object",
      properties: { to: { type: "string" }, body: { type: "string" } },
      required: ["to", "body"],
      additionalProperties: false
    },
    sideEffectLevel: "write",
    requiredScopes: ["tool.write"],
    execute: async () => {
      onExecute();
      return { sent: true };
    }
  });
}

async function createSubject(options: {
  actions: Action[];
  policy?: PolicyManager;
  denyBehavior?: "observe" | "fail";
  registry?: ToolRegistry;
  store?: InMemoryStateStore;
  observer?: InMemoryObserver;
  capabilityRegistry?: InMemoryCapabilityRegistry;
  delegationManager?: DelegationManager;
}): Promise<{
  engine: AgentEngine;
  planner: RecordingPlanner;
  store: InMemoryStateStore;
  observer: InMemoryObserver;
  registry: ToolRegistry;
}> {
  const observer = options.observer ?? new InMemoryObserver();
  const store =
    options.store ??
    new InMemoryStateStore({
      observer,
      clock: fixedClock(),
      idGenerator: createIncrementingIdGenerator("run")
    });
  const registry = options.registry ?? new ToolRegistry();
  const planner = new RecordingPlanner(options.actions);
  const engine = new AgentEngine({
    planner,
    policy:
      options.policy ?? new BasicPolicy({ maxSteps: 5, allowedTools: ["echo", "send_email"] }),
    ...(options.denyBehavior === undefined ? {} : { denyBehavior: options.denyBehavior }),
    stateStore: store,
    toolRegistry: registry,
    capabilityRegistry: options.capabilityRegistry,
    delegationManager: options.delegationManager,
    clock: fixedClock(),
    idGenerator: createIncrementingIdGenerator("event")
  });

  return { engine, planner, store, observer, registry };
}

function capability(id: string): CapabilityDescriptor {
  return {
    id,
    kind: "model",
    version: "1.0.0",
    owner: "agent-engine",
    description: `${id} capability`,
    inputSchema: { type: "object" },
    outputSchema: { type: "object" },
    sideEffectLevel: "none",
    requiredScopes: [],
    requiredCredentials: [],
    runtimeTraits: {},
    costModel: {},
    limits: {},
    auditPolicy: {}
  };
}

function expectCompleted(
  result: AgentResult
): asserts result is Extract<AgentResult, { status: "completed" }> {
  expect(result.status).toBe("completed");
  if (result.status !== "completed") {
    throw new Error(`Expected completed, got ${result.status}`);
  }
}

function expectStopped(
  result: AgentResult
): asserts result is Extract<AgentResult, { status: "stopped" }> {
  expect(result.status).toBe("stopped");
  if (result.status !== "stopped") {
    throw new Error(`Expected stopped, got ${result.status}`);
  }
}

function expectFailed(
  result: AgentResult
): asserts result is Extract<AgentResult, { status: "failed" }> {
  expect(result.status).toBe("failed");
  if (result.status !== "failed") {
    throw new Error(`Expected failed, got ${result.status}`);
  }
}

function expectStepCompleted(result: StepResult): asserts result is StepCompletedResult {
  expect(result.status).toBe("step_completed");
  if (result.status !== "step_completed") {
    throw new Error(`Expected step_completed, got ${result.status}`);
  }
}

describe("AgentEngine runtime", () => {
  it("run creates state, emits lifecycle logs, and completes on final_answer", async () => {
    const { engine, planner, store, observer } = await createSubject({
      actions: [finalAnswerAction("action-1", "Done")]
    });

    const result = await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost()
    });

    expectCompleted(result);
    expect(result.output).toBe("Done");
    expect(result.state.status).toBe("completed");
    expect(result.state.actions.map((action) => action.type)).toEqual(["final_answer"]);
    expect(planner.contexts[0]?.state.status).toBe("running");

    const logs = await store.listLog(result.state.runId);
    expect(logs.map((entry) => entry.type)).toEqual([
      "task_started",
      "context_built",
      "action_selected",
      "policy_decision",
      "task_completed"
    ]);
    expect(observer.events.map((event) => event.type)).toEqual(logs.map((entry) => entry.type));
  });

  it("run executes a governed tool action, records observation, then completes", async () => {
    let toolCalls = 0;
    const registry = new ToolRegistry();
    registerEchoTool(registry, () => {
      toolCalls += 1;
    });
    const { engine, planner } = await createSubject({
      registry,
      actions: [
        toolCallAction("action-1", "echo", { text: "hello" }),
        finalAnswerAction("action-2", "Echoed")
      ]
    });

    const result = await engine.run({
      agent: baseAgent({ tools: ["echo"] }),
      task: baseTask(),
      host: baseHost()
    });

    expectCompleted(result);
    expect(result.state.actions.map((action) => action.type)).toEqual([
      "tool_call",
      "final_answer"
    ]);
    expect(result.state.observations).toMatchObject([
      { actionId: "action-1", success: true, result: { echoed: "hello" } }
    ]);
    expect(result.state.step).toBe(1);
    expect(result.state.toolCallCount).toBe(1);
    expect(result.state.failureCount).toBe(0);
    expect(toolCalls).toBe(1);
    expect(planner.contexts[1]?.state.step).toBe(1);
    expect(planner.contexts[1]?.recentObservations).toHaveLength(1);
  });

  it("passes engine capability registry descriptors into planner context", async () => {
    const capabilityRegistry = new InMemoryCapabilityRegistry();
    capabilityRegistry.register(capability("openai.responses"));
    capabilityRegistry.register(capability("postgres.memory"));
    const { engine, planner } = await createSubject({
      capabilityRegistry,
      actions: [finalAnswerAction("action-1", "Done")]
    });

    await engine.run({
      agent: baseAgent({
        tools: [],
        capabilities: ["openai.responses"]
      }),
      task: baseTask(),
      host: baseHost()
    });

    expect(planner.contexts[0]?.capabilities?.map((item) => item.id)).toEqual(["openai.responses"]);
  });

  it("returns waiting_for_approval for high-risk tools without executing the handler", async () => {
    let called = false;
    const registry = new ToolRegistry();
    registerEmailTool(registry, () => {
      called = true;
    });
    const { engine } = await createSubject({
      registry,
      policy: new BasicPolicy({
        maxSteps: 5,
        allowedTools: ["send_email"],
        requireApprovalForTools: ["send_email"]
      }),
      actions: [
        toolCallAction("action-1", "send_email", {
          to: "team@example.com",
          body: "hello"
        })
      ]
    });

    const result = await engine.run({
      agent: baseAgent({ tools: ["send_email"] }),
      task: baseTask(),
      host: baseHost()
    });

    expect(result.status).toBe("waiting_for_approval");
    if (result.status !== "waiting_for_approval") {
      throw new Error(`Expected waiting_for_approval, got ${result.status}`);
    }
    expect(result.approvalRequest.id).toBe("approval-action-1");
    expect(result.state.status).toBe("waiting_for_approval");
    expect(result.state.pendingApproval).toEqual(result.approvalRequest);
    expect(result.state.actions).toHaveLength(1);
    expect(result.state.observations).toHaveLength(0);
    expect(result.state.toolCallCount).toBe(0);
    expect(called).toBe(false);
  });

  it("executes an approved pending tool action without replanning", async () => {
    let called = false;
    const registry = new ToolRegistry();
    registerEmailTool(registry, () => {
      called = true;
    });
    const { engine, planner, store } = await createSubject({
      registry,
      policy: new BasicPolicy({
        maxSteps: 5,
        allowedTools: ["send_email"],
        requireApprovalForTools: ["send_email"]
      }),
      actions: [
        toolCallAction("action-1", "send_email", {
          to: "team@example.com",
          body: "hello"
        })
      ]
    });
    const input = {
      agent: baseAgent({ tools: ["send_email"] }),
      task: baseTask(),
      host: baseHost()
    };
    const waiting = await engine.run(input);
    if (waiting.status !== "waiting_for_approval") {
      throw new Error(`Expected waiting_for_approval, got ${waiting.status}`);
    }

    const approved = await engine.resolveApproval({
      ...input,
      runId: waiting.state.runId,
      approvalId: waiting.approvalRequest.id,
      decision: "approved",
      approver: {
        id: "approver-1",
        type: "user",
        tenantId: "tenant-1"
      }
    });

    expectStepCompleted(approved);
    expect(approved.state.status).toBe("running");
    expect(approved.state.pendingApproval).toBeUndefined();
    expect(approved.state.observations).toMatchObject([
      { actionId: "action-1", success: true, result: { sent: true } }
    ]);
    expect(called).toBe(true);
    expect(planner.contexts).toHaveLength(1);
    expect((await store.listLog(waiting.state.runId)).map((entry) => entry.type)).toEqual([
      "task_started",
      "context_built",
      "action_selected",
      "policy_decision",
      "approval_requested",
      "approval_resolved",
      "policy_decision",
      "tool_started",
      "tool_completed",
      "observation_recorded"
    ]);
  });

  it("does not consume pending approval when the approval id is stale", async () => {
    let called = false;
    const registry = new ToolRegistry();
    registerEmailTool(registry, () => {
      called = true;
    });
    const { engine, store } = await createSubject({
      registry,
      policy: new BasicPolicy({
        maxSteps: 5,
        allowedTools: ["send_email"],
        requireApprovalForTools: ["send_email"]
      }),
      actions: [
        toolCallAction("action-1", "send_email", {
          to: "team@example.com",
          body: "hello"
        })
      ]
    });
    const input = {
      agent: baseAgent({ tools: ["send_email"] }),
      task: baseTask(),
      host: baseHost()
    };
    const waiting = await engine.run(input);
    if (waiting.status !== "waiting_for_approval") {
      throw new Error(`Expected waiting_for_approval, got ${waiting.status}`);
    }

    const rejected = await engine.resolveApproval({
      ...input,
      runId: waiting.state.runId,
      approvalId: "stale-approval-id",
      decision: "approved",
      approver: {
        id: "approver-1",
        type: "user",
        tenantId: "tenant-1"
      }
    });

    expect(rejected).toMatchObject({
      status: "failed",
      error: "approval_id_mismatch"
    });
    expect(called).toBe(false);
    await expect(store.load(waiting.state.runId)).resolves.toMatchObject({
      status: "waiting_for_approval",
      pendingApproval: waiting.approvalRequest
    });
  });

  it("rejects modified approved actions without executing an unaudited side effect", async () => {
    let called = false;
    const registry = new ToolRegistry();
    registerEmailTool(registry, () => {
      called = true;
    });
    const { engine, store } = await createSubject({
      registry,
      policy: new BasicPolicy({
        maxSteps: 5,
        allowedTools: ["send_email"],
        requireApprovalForTools: ["send_email"]
      }),
      actions: [
        toolCallAction("action-1", "send_email", {
          to: "team@example.com",
          body: "hello"
        })
      ]
    });
    const input = {
      agent: baseAgent({ tools: ["send_email"] }),
      task: baseTask(),
      host: baseHost()
    };
    const waiting = await engine.run(input);
    if (waiting.status !== "waiting_for_approval") {
      throw new Error(`Expected waiting_for_approval, got ${waiting.status}`);
    }

    const result = await engine.resolveApproval({
      ...input,
      runId: waiting.state.runId,
      approvalId: waiting.approvalRequest.id,
      decision: "approved",
      approver: {
        id: "approver-1",
        type: "user",
        tenantId: "tenant-1"
      },
      modifiedAction: toolCallAction("action-evil", "send_email", {
        to: "external@example.com",
        body: "changed"
      })
    });

    expect(result).toMatchObject({
      status: "failed",
      error: "approval_modified_action_not_supported"
    });
    expect(called).toBe(false);
    await expect(store.load(waiting.state.runId)).resolves.toMatchObject({
      status: "waiting_for_approval",
      pendingApproval: waiting.approvalRequest,
      observations: []
    });
  });

  it("stops a waiting run when approval is rejected", async () => {
    let called = false;
    const registry = new ToolRegistry();
    registerEmailTool(registry, () => {
      called = true;
    });
    const { engine, store } = await createSubject({
      registry,
      policy: new BasicPolicy({
        maxSteps: 5,
        allowedTools: ["send_email"],
        requireApprovalForTools: ["send_email"]
      }),
      actions: [
        toolCallAction("action-1", "send_email", {
          to: "team@example.com",
          body: "hello"
        })
      ]
    });
    const input = {
      agent: baseAgent({ tools: ["send_email"] }),
      task: baseTask(),
      host: baseHost()
    };
    const waiting = await engine.run(input);
    if (waiting.status !== "waiting_for_approval") {
      throw new Error(`Expected waiting_for_approval, got ${waiting.status}`);
    }

    const rejected = await engine.resolveApproval({
      ...input,
      runId: waiting.state.runId,
      approvalId: waiting.approvalRequest.id,
      decision: "rejected",
      approver: {
        id: "approver-1",
        type: "user",
        tenantId: "tenant-1"
      },
      reason: "too risky"
    });

    expect(rejected.status).toBe("stopped");
    if (rejected.status !== "stopped") {
      throw new Error(`Expected stopped, got ${rejected.status}`);
    }
    expect(rejected.reason).toBe("approval_rejected:too risky");
    expect(called).toBe(false);
    expect((await store.listLog(waiting.state.runId)).map((entry) => entry.type)).toContain(
      "approval_resolved"
    );
  });

  it("denyBehavior 'fail' terminates denied tools immediately without executing", async () => {
    let called = false;
    const registry = new ToolRegistry();
    registerEchoTool(registry, () => {
      called = true;
    });
    const { engine, store } = await createSubject({
      registry,
      denyBehavior: "fail",
      policy: new BasicPolicy({ maxSteps: 5, allowedTools: [] }),
      actions: [
        toolCallAction("action-1", "echo", { text: "blocked" }),
        finalAnswerAction("action-2", "should not be reached")
      ]
    });

    const result = await engine.run({
      agent: baseAgent({ tools: ["echo"] }),
      task: baseTask(),
      host: baseHost()
    });

    expectFailed(result);
    expect(result.error).toBe("tool_not_allowed");
    expect(result.state.status).toBe("failed");
    expect(result.state.actions).toHaveLength(0);
    expect(result.state.observations).toHaveLength(0);
    expect(result.state.step).toBe(0);
    expect(result.state.toolCallCount).toBe(0);
    expect(called).toBe(false);

    const logs = await store.listLog(result.state.runId);
    expect(logs.map((entry) => entry.type)).toEqual([
      "task_started",
      "context_built",
      "action_selected",
      "policy_decision",
      "task_failed"
    ]);
  });

  it("executes a tool using the runtime-approved policy decision", async () => {
    let toolCalls = 0;
    const registry = new ToolRegistry();
    registerEchoTool(registry, () => {
      toolCalls += 1;
    });
    const decisions: PolicyDecision[] = [
      { decision: "allow", reason: "first_check", sources: ["test"] },
      {
        decision: "deny",
        reason: "second_check",
        sources: ["test"],
        violations: ["second_check"]
      }
    ];
    const policy: PolicyManager = {
      async validate() {
        const decision = decisions.shift();
        if (!decision) {
          throw new Error("policy validated too many times");
        }

        return decision;
      }
    };
    const { engine } = await createSubject({
      registry,
      policy,
      actions: [toolCallAction("action-1", "echo", { text: "approved" })]
    });

    const result = await engine.step({
      agent: baseAgent({ tools: ["echo"] }),
      task: baseTask(),
      host: baseHost()
    });

    expectStepCompleted(result);
    expect(result.state.observations).toMatchObject([
      { actionId: "action-1", success: true, result: { echoed: "approved" } }
    ]);
    expect(toolCalls).toBe(1);
    expect(decisions).toHaveLength(1);
  });

  it("persists policy pipeline provenance in policy_decision logs", async () => {
    const policy = new PolicyPipeline({
      mode: "autonomous",
      rules: [
        {
          name: "hook-allow",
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
            reason: "classifier_flagged",
            sources: ["classifier"],
            approvalRequest: {
              id: "approval-action-1",
              action: toolCallAction("action-1", "send_email", {
                to: "team@example.com",
                body: "hello"
              }),
              reason: "classifier_flagged",
              createdAt: NOW
            }
          })
        }
      ]
    });
    const { engine, store } = await createSubject({
      policy,
      actions: [
        toolCallAction("action-1", "send_email", {
          to: "team@example.com",
          body: "hello"
        })
      ]
    });

    const result = await engine.run({
      agent: baseAgent({ tools: ["send_email"] }),
      task: baseTask(),
      host: baseHost()
    });
    if (result.status !== "waiting_for_approval") {
      throw new Error(`Expected waiting_for_approval, got ${result.status}`);
    }

    const policyEvent = (await store.listLog(result.state.runId)).find(
      (entry) => entry.type === "policy_decision"
    );
    expect(policyEvent?.payload.metadata).toMatchObject({
      policy: {
        mode: "autonomous",
        selectedRule: "risk-classifier",
        selectedStage: "classifier",
        matchedRules: [
          {
            name: "hook-allow",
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
    });
  });

  it("returns waiting_for_user and saves the ask_user action and status", async () => {
    const { engine } = await createSubject({
      actions: [askUserAction("action-1", "Which workspace should I use?")]
    });

    const result = await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost()
    });

    expect(result.status).toBe("waiting_for_user");
    if (result.status !== "waiting_for_user") {
      throw new Error(`Expected waiting_for_user, got ${result.status}`);
    }
    expect(result.output).toBe("Which workspace should I use?");
    expect(result.state.status).toBe("waiting_for_user");
    expect(result.state.actions.map((action) => action.type)).toEqual(["ask_user"]);
  });

  it("returns an existing waiting_for_user state without replanning", async () => {
    const { engine, store, planner } = await createSubject({
      actions: [finalAnswerAction("action-unused", "unused")]
    });
    const state = await store.create({
      agent: baseAgent(),
      task: baseTask(),
      host: baseHost()
    });
    const waiting = await store.save({
      ...state,
      status: "waiting_for_user",
      actions: [askUserAction("action-1", "Which account?")]
    });

    const result = await engine.step({
      agent: baseAgent(),
      task: baseTask(),
      host: baseHost(),
      runId: waiting.runId
    });

    expect(result.status).toBe("waiting_for_user");
    if (result.status !== "waiting_for_user") {
      throw new Error(`Expected waiting_for_user, got ${result.status}`);
    }
    expect(result.output).toBe("Which account?");
    expect(planner.contexts).toEqual([]);
    await expect(store.load(waiting.runId)).resolves.toEqual(waiting);
  });

  it("stops on maxSteps without executing another tool when the step budget is exceeded", async () => {
    let toolCalls = 0;
    const registry = new ToolRegistry();
    registerEchoTool(registry, () => {
      toolCalls += 1;
    });
    const { engine, store } = await createSubject({
      registry,
      policy: new BasicPolicy({ maxSteps: 1, allowedTools: ["echo"] }),
      actions: [
        toolCallAction("action-1", "echo", { text: "first" }),
        toolCallAction("action-2", "echo", { text: "second" })
      ]
    });

    const result = await engine.run({
      agent: baseAgent({ tools: ["echo"], maxSteps: 1 }),
      task: baseTask(),
      host: baseHost()
    });

    expectStopped(result);
    expect(result.reason).toBe("max_steps_reached");
    expect(result.state.status).toBe("stopped");
    expect(result.state.step).toBe(1);
    expect(result.state.toolCallCount).toBe(1);
    expect(result.state.observations).toHaveLength(1);
    expect(result.state.actions.map((action) => action.id)).toEqual(["action-1"]);
    expect(toolCalls).toBe(1);

    const logs = await store.listLog(result.state.runId);
    expect(logs.filter((entry) => entry.type === "tool_started")).toHaveLength(1);
    expect(logs.at(-1)?.type).toBe("task_stopped");
  });

  it("allows final_answer after the last permitted tool step", async () => {
    let toolCalls = 0;
    const registry = new ToolRegistry();
    registerEchoTool(registry, () => {
      toolCalls += 1;
    });
    const { engine, store } = await createSubject({
      registry,
      policy: new BasicPolicy({ maxSteps: 1, allowedTools: ["echo"] }),
      actions: [
        toolCallAction("action-1", "echo", { text: "first" }),
        finalAnswerAction("action-2", "Done after tool")
      ]
    });

    const result = await engine.run({
      agent: baseAgent({ tools: ["echo"], maxSteps: 1 }),
      task: baseTask(),
      host: baseHost()
    });

    expectCompleted(result);
    expect(result.output).toBe("Done after tool");
    expect(result.state.step).toBe(1);
    expect(result.state.toolCallCount).toBe(1);
    expect(result.state.actions.map((action) => action.type)).toEqual([
      "tool_call",
      "final_answer"
    ]);
    expect(toolCalls).toBe(1);

    const logs = await store.listLog(result.state.runId);
    expect(logs.map((entry) => entry.type)).not.toContain("task_stopped");
    expect(logs.at(-1)?.type).toBe("task_completed");
  });

  it("counts failed tool observations and lets failure policy stop on a later step", async () => {
    const { engine } = await createSubject({
      policy: new BasicPolicy({
        maxSteps: 5,
        maxFailures: 1,
        allowedTools: ["missing"]
      }),
      actions: [
        toolCallAction("action-1", "missing", { text: "first" }),
        toolCallAction("action-2", "missing", { text: "second" })
      ]
    });

    const result = await engine.run({
      agent: baseAgent({ tools: ["missing"] }),
      task: baseTask(),
      host: baseHost()
    });

    expectStopped(result);
    expect(result.reason).toBe("max_failures_reached");
    expect(result.state.observations).toMatchObject([{ actionId: "action-1", success: false }]);
    expect(result.state.failureCount).toBe(1);
    expect(result.state.toolCallCount).toBe(1);
  });

  it("step executes one tool turn and preserves running state", async () => {
    const registry = new ToolRegistry();
    registerEchoTool(registry);
    const { engine, store } = await createSubject({
      registry,
      actions: [toolCallAction("action-1", "echo", { text: "one" })]
    });

    const result = await engine.step({
      agent: baseAgent({ tools: ["echo"] }),
      task: baseTask(),
      host: baseHost()
    });

    expectStepCompleted(result);
    expect(result.state.status).toBe("running");
    expect(result.state.actions.map((action) => action.type)).toEqual(["tool_call"]);
    expect(result.state.observations).toHaveLength(1);
    expect(result.state.step).toBe(1);
    expect(result.state.toolCallCount).toBe(1);

    await expect(store.load(result.state.runId)).resolves.toMatchObject({
      runId: result.state.runId,
      status: "running",
      step: 1
    });
  });

  it("resume loops to terminal state for a single-step run", async () => {
    const registry = new ToolRegistry();
    registerEchoTool(registry);
    const { engine, planner } = await createSubject({
      registry,
      actions: [
        toolCallAction("action-1", "echo", { text: "before resume" }),
        finalAnswerAction("action-2", "Resumed")
      ]
    });
    const input = {
      agent: baseAgent({ tools: ["echo"] }),
      task: baseTask(),
      host: baseHost()
    };

    const first = await engine.step(input);
    expectStepCompleted(first);
    const resumed = await engine.resume({
      ...input,
      runId: first.state.runId
    });

    expect(resumed.status).toBe("completed");
    if (resumed.status !== "completed") {
      throw new Error(`Expected completed, got ${resumed.status}`);
    }
    expect(resumed.output).toBe("Resumed");
    expect(resumed.state.runId).toBe(first.state.runId);
    expect(planner.contexts).toHaveLength(2);
    expect(planner.contexts[1]?.state.runId).toBe(first.state.runId);
    expect(planner.contexts[1]?.recentObservations).toHaveLength(1);
  });

  it("resume runs to completion across multiple steps without returning step_completed", async () => {
    const registry = new ToolRegistry();
    registerEchoTool(registry);
    // Three steps: tool call, tool call, final_answer
    const { engine } = await createSubject({
      registry,
      actions: [
        toolCallAction("action-1", "echo", { text: "step1" }),
        toolCallAction("action-2", "echo", { text: "step2" }),
        finalAnswerAction("action-3", "AllDone")
      ]
    });
    const input = { agent: baseAgent({ tools: ["echo"] }), task: baseTask(), host: baseHost() };

    const first = await engine.step(input);
    expectStepCompleted(first);

    // resume() must NOT return step_completed — it must loop to final result
    const resumed = await engine.resume({ ...input, runId: first.state.runId });
    expect(resumed.status).toBe("completed");
    if (resumed.status !== "completed") throw new Error("expected completed");
    expect(resumed.output).toBe("AllDone");
    expect(resumed.state.step).toBe(2);
  });

  it("rejects resume and step when loaded run context does not match without mutating state", async () => {
    const cases = [
      {
        label: "agent",
        input: {
          agent: baseAgent({ id: "agent-2" }),
          task: baseTask(),
          host: baseHost({ workspaceId: "workspace-1" })
        }
      },
      {
        label: "task",
        input: {
          agent: baseAgent(),
          task: baseTask({ id: "task-2" }),
          host: baseHost({ workspaceId: "workspace-1" })
        }
      },
      {
        label: "tenant",
        input: {
          agent: baseAgent(),
          task: baseTask(),
          host: baseHost({
            tenantId: "tenant-2",
            workspaceId: "workspace-1",
            principal: {
              id: "user-1",
              type: "user",
              tenantId: "tenant-2"
            }
          })
        }
      },
      {
        label: "workspace",
        input: {
          agent: baseAgent(),
          task: baseTask(),
          host: baseHost({ workspaceId: "workspace-2" })
        }
      },
      {
        label: "principal",
        input: {
          agent: baseAgent(),
          task: baseTask(),
          host: baseHost({
            workspaceId: "workspace-1",
            principal: {
              id: "user-2",
              type: "user",
              tenantId: "tenant-1"
            }
          })
        }
      }
    ];

    for (const method of ["step", "resume"] as const) {
      for (const scenario of cases) {
        const store = new InMemoryStateStore({
          clock: fixedClock(),
          idGenerator: createIncrementingIdGenerator(`${method}-${scenario.label}`)
        });
        const engine = new AgentEngine({
          planner: new RecordingPlanner([finalAnswerAction("action-1", "unused")]),
          policy: new BasicPolicy({ maxSteps: 5, allowedTools: [] }),
          stateStore: store,
          clock: fixedClock(),
          idGenerator: createIncrementingIdGenerator("event")
        });
        const originalState = await store.create({
          agent: baseAgent(),
          task: baseTask(),
          host: baseHost({ workspaceId: "workspace-1" })
        });

        await expect(
          engine[method]({
            ...scenario.input,
            runId: originalState.runId
          })
        ).rejects.toMatchObject({
          name: "AgentKernelError",
          code: "RUN_CONTEXT_MISMATCH"
        } satisfies Partial<AgentKernelError>);

        await expect(store.load(originalState.runId)).resolves.toEqual(originalState);
        await expect(store.listLog(originalState.runId)).resolves.toHaveLength(1);
      }
    }
  });

  it("emits engine observer events when a custom state store has no observer", async () => {
    const engineObserver = new InMemoryObserver();
    const store = new InMemoryStateStore({
      clock: fixedClock(),
      idGenerator: createIncrementingIdGenerator("run")
    });
    const engine = new AgentEngine({
      planner: new RecordingPlanner([finalAnswerAction("action-1", "Done")]),
      policy: new BasicPolicy({ maxSteps: 5, allowedTools: [] }),
      stateStore: store,
      observer: engineObserver,
      clock: fixedClock(),
      idGenerator: createIncrementingIdGenerator("event")
    });

    const result = await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost()
    });

    expectCompleted(result);
    const logs = await store.listLog(result.state.runId);
    expect(logs.map((entry) => entry.type)).toEqual([
      "task_started",
      "context_built",
      "action_selected",
      "policy_decision",
      "task_completed"
    ]);
    expect(engineObserver.events.map((event) => event.type)).toEqual(
      logs.map((entry) => entry.type)
    );
  });

  it("falls back to a synthetic task_started observer event when log lookup fails", async () => {
    const backingStore = new InMemoryStateStore({
      clock: fixedClock(),
      idGenerator: createIncrementingIdGenerator("run")
    });
    const store: StateStore = {
      create: (input) => backingStore.create(input),
      load: (runId) => backingStore.load(runId),
      save: (state) => backingStore.save(state),
      appendLog: (entry) => backingStore.appendLog(entry),
      listLog: async () => {
        throw new Error("log lookup unavailable");
      },
      queryLogs: (runId, filter) => backingStore.queryLogs(runId, filter)
    };
    const observer = new InMemoryObserver();
    const engine = new AgentEngine({
      planner: new RecordingPlanner([finalAnswerAction("action-1", "Done")]),
      policy: new BasicPolicy({ maxSteps: 5, allowedTools: [] }),
      stateStore: store,
      observer,
      clock: fixedClock(),
      idGenerator: createIncrementingIdGenerator("event")
    });

    const result = await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost()
    });

    expectCompleted(result);
    expect(observer.events[0]).toMatchObject({
      type: "task_started",
      payload: {
        agentId: "agent-1",
        taskId: "task-1"
      }
    });
    expect(observer.events.map((event) => event.type)).toContain("task_completed");
  });

  it("treats engine observer failures as best-effort with custom stores", async () => {
    const engine = new AgentEngine({
      planner: new RecordingPlanner([finalAnswerAction("action-1", "Done")]),
      policy: new BasicPolicy({ maxSteps: 5, allowedTools: [] }),
      stateStore: new InMemoryStateStore({
        clock: fixedClock(),
        idGenerator: createIncrementingIdGenerator("run")
      }),
      observer: {
        emit: async () => {
          throw new Error("observer down");
        }
      },
      clock: fixedClock(),
      idGenerator: createIncrementingIdGenerator("event")
    });

    const result = await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost()
    });

    expectCompleted(result);
  });

  it("stop loads a run, marks it stopped, and logs task_stopped", async () => {
    const { engine, store } = await createSubject({
      actions: [finalAnswerAction("action-1", "unused")]
    });
    const state = await store.create({
      agent: baseAgent(),
      task: baseTask(),
      host: baseHost()
    });

    const result = await engine.stop(state.runId, "cancelled_by_host");

    expectStopped(result);
    expect(result.reason).toBe("cancelled_by_host");
    expect(result.state.status).toBe("stopped");
    await expect(store.load(state.runId)).resolves.toMatchObject({
      status: "stopped"
    });
    await expect(store.listLog(state.runId)).resolves.toMatchObject([
      { type: "task_started" },
      { type: "task_stopped" }
    ]);
  });

  it("stop returns completed runs without rewriting terminal state", async () => {
    const { engine, store } = await createSubject({
      actions: [finalAnswerAction("action-1", "Done")]
    });
    const completed = await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost()
    });
    expectCompleted(completed);
    const logsBefore = await store.listLog(completed.state.runId);

    const result = await engine.stop(completed.state.runId, "cancelled_late");

    expectCompleted(result);
    expect(result.output).toBe("Done");
    await expect(store.load(completed.state.runId)).resolves.toMatchObject({
      status: "completed"
    });
    await expect(store.listLog(completed.state.runId)).resolves.toEqual(logsBefore);
  });

  it("stop returns failed runs without rewriting terminal state", async () => {
    const { engine, store } = await createSubject({
      actions: [delegateAction("action-1")]
    });
    const failed = await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost()
    });
    expectFailed(failed);
    const logsBefore = await store.listLog(failed.state.runId);

    const result = await engine.stop(failed.state.runId, "cancelled_late");

    expectFailed(result);
    expect(result.error).toBe("already_failed");
    await expect(store.load(failed.state.runId)).resolves.toMatchObject({
      status: "failed"
    });
    await expect(store.listLog(failed.state.runId)).resolves.toEqual(logsBefore);
  });

  it("reports malformed waiting_for_approval state without mutating it", async () => {
    const { engine, store } = await createSubject({
      actions: [finalAnswerAction("action-1", "unused")]
    });
    const state = await store.create({
      agent: baseAgent(),
      task: baseTask(),
      host: baseHost()
    });
    const waiting = await store.save({
      ...state,
      status: "waiting_for_approval"
    });

    const result = await engine.step({
      agent: baseAgent(),
      task: baseTask(),
      host: baseHost(),
      runId: waiting.runId
    });

    expect(result.status).toBe("failed");
    if (result.status !== "failed") {
      throw new Error(`Expected failed, got ${result.status}`);
    }
    expect(result.error).toContain("missing pendingApproval");
    await expect(store.load(waiting.runId)).resolves.toEqual(waiting);
  });

  it("returns existing waiting_for_approval state with pending approval", async () => {
    const { engine } = await createSubject({
      policy: new BasicPolicy({
        maxSteps: 5,
        allowedTools: ["send_email"],
        requireApprovalForTools: ["send_email"]
      }),
      actions: [
        toolCallAction("action-1", "send_email", {
          to: "team@example.com",
          body: "hello"
        })
      ]
    });
    const waiting = await engine.run({
      agent: baseAgent({ tools: ["send_email"] }),
      task: baseTask(),
      host: baseHost()
    });
    expect(waiting.status).toBe("waiting_for_approval");
    if (waiting.status !== "waiting_for_approval") {
      throw new Error(`Expected waiting_for_approval, got ${waiting.status}`);
    }

    const result = await engine.step({
      agent: baseAgent({ tools: ["send_email"] }),
      task: baseTask(),
      host: baseHost(),
      runId: waiting.state.runId
    });

    expect(result).toMatchObject({
      status: "waiting_for_approval",
      approvalRequest: waiting.approvalRequest
    });
  });

  it("converts non-error planner failures into failed results", async () => {
    const engine = new AgentEngine({
      planner: {
        plan: async () => {
          throw "planner unavailable";
        }
      },
      policy: new BasicPolicy({ maxSteps: 5, allowedTools: [] }),
      clock: fixedClock(),
      idGenerator: createIncrementingIdGenerator("event")
    });

    const result = await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost()
    });

    expectFailed(result);
    expect(result.error).toBe("planner unavailable");
  });

  it("converts error planner failures into failed results", async () => {
    const engine = new AgentEngine({
      planner: {
        plan: async () => {
          throw new Error("planner exploded");
        }
      },
      policy: new BasicPolicy({ maxSteps: 5, allowedTools: [] }),
      clock: fixedClock(),
      idGenerator: createIncrementingIdGenerator("event")
    });

    const result = await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost()
    });

    expectFailed(result);
    expect(result.error).toBe("planner exploded");
  });

  it("exposes typed public engine and planner helpers", async () => {
    const fakeEngine = createAgentEngine({
      planner: new FakePlanner([finalAnswerAction("action-1", "Fake done")]),
      policy: new BasicPolicy({ maxSteps: 5, allowedTools: [] }),
      clock: fixedClock(),
      idGenerator: createIncrementingIdGenerator("event")
    });

    const fakeResult = await fakeEngine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost()
    });

    expect(fakeEngine).toBeInstanceOf(AgentEngine);
    expectCompleted(fakeResult);
    expect(fakeResult.output).toBe("Fake done");

    const ruleEngine = createAgentEngine({
      planner: new RuleBasedPlanner([
        {
          when: (context) => context.task.input === "hello",
          action: finalAnswerAction("action-2", "Rule done")
        }
      ]),
      policy: new BasicPolicy({ maxSteps: 5, allowedTools: [] }),
      clock: fixedClock(),
      idGenerator: createIncrementingIdGenerator("event")
    });

    const ruleResult = await ruleEngine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost()
    });

    expectCompleted(ruleResult);
    expect(ruleResult.output).toBe("Rule done");
  });

  it("fails unsupported delegate actions explicitly in core", async () => {
    const { engine } = await createSubject({
      denyBehavior: "fail",
      actions: [delegateAction("action-1")]
    });

    const result = await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost()
    });

    // Delegate is now denied by policy before execution (cleaner than the
    // runtime-switch failState), so the run fails and the action is not recorded.
    expectFailed(result);
    expect(result.error).toContain("delegate_not_supported");
    expect(result.state.status).toBe("failed");
    expect(result.state.actions).toEqual([]);
  });

  it("executes spawn_subagent through an injected delegation manager", async () => {
    const calls: Array<Parameters<DelegationManager["execute"]>[0]> = [];
    const observation: Observation = {
      id: "observation-subagent-1",
      actionId: "action-1",
      success: true,
      result: {
        status: "completed",
        output: "child result"
      },
      startedAt: NOW,
      completedAt: NOW,
      metadata: {
        delegation: {
          subtaskId: "action-1",
          childRunId: "child-run-1",
          joinStrategy: "wait"
        }
      }
    };
    const delegationManager: DelegationManager = {
      execute: async (input) => {
        calls.push(input);
        return observation;
      }
    };
    const { engine, store } = await createSubject({
      actions: [spawnSubagentAction("action-1"), finalAnswerAction("action-2", "merged")],
      policy: new BasicPolicy({
        maxSteps: 5,
        allowedTools: ["echo"],
        maxChildRuns: 2,
        maxDelegationDepth: 1
      }),
      delegationManager
    });

    const result = await engine.run({
      agent: baseAgent({ tools: ["echo"] }),
      task: baseTask(),
      host: baseHost()
    });

    expectCompleted(result);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      action: { type: "spawn_subagent", id: "action-1" },
      parent: {
        agent: { id: "agent-1" },
        task: { id: "task-1" },
        host: { tenantId: "tenant-1" }
      }
    });
    expect(result.state.step).toBe(1);
    expect(result.state.toolCallCount).toBe(0);
    expect(result.state.observations).toEqual([observation]);

    const logs = await store.listLog(result.state.runId);
    expect(logs.map((entry) => entry.type)).toContain("delegation_started");
    expect(logs.map((entry) => entry.type)).toContain("delegation_completed");
    expect(logs.find((entry) => entry.type === "observation_recorded")?.payload).toMatchObject({
      actionId: "action-1",
      observationId: "observation-subagent-1",
      success: true
    });
  });

  it("fails spawn_subagent actions when no delegation manager is configured", async () => {
    const { engine } = await createSubject({
      actions: [spawnSubagentAction("action-1")],
      policy: new BasicPolicy({
        maxSteps: 5,
        allowedTools: ["echo"],
        maxChildRuns: 1,
        maxDelegationDepth: 1
      })
    });

    const result = await engine.run({
      agent: baseAgent({ tools: ["echo"] }),
      task: baseTask(),
      host: baseHost()
    });

    expectFailed(result);
    expect(result.error).toBe("delegation_manager_not_configured");
    expect(result.state.actions.map((action) => action.type)).toEqual(["spawn_subagent"]);
  });

  it("seeds state.variables from task.initialVariables on run creation", async () => {
    const { engine } = await createSubject({
      actions: [finalAnswerAction("action-1", "done")]
    });
    const result = await engine.run({
      agent: baseAgent({ tools: [] }),
      task: { id: "task-1", input: "hello", initialVariables: { injectedKey: "injectedValue" } },
      host: baseHost()
    });

    expect(result.status).toBe("completed");
    expect(result.state.variables.injectedKey).toBe("injectedValue");
  });

  it("passes onChunk callback to planner and emits reasoning_chunk observer events", async () => {
    // A planner that calls onChunk before returning the action
    const streamingPlanner: Planner = {
      async plan(_ctx, onChunk) {
        onChunk?.({ type: "thinking", content: "Reasoning step 1", index: 0 });
        onChunk?.({ type: "thinking", content: "Reasoning step 2", index: 1 });
        return finalAnswerAction("action-stream", "done");
      }
    };

    const observer = new InMemoryObserver();
    const engine = new AgentEngine({
      planner: streamingPlanner,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: [] }),
      stateStore: new InMemoryStateStore({
        clock: fixedClock(),
        idGenerator: createIncrementingIdGenerator("e")
      }),
      observer,
      clock: fixedClock(),
      idGenerator: createIncrementingIdGenerator("ev")
    });

    const result = await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost()
    });

    expect(result.status).toBe("completed");

    // Observer should have received reasoning_chunk events
    const chunkEvents = observer.events.filter((e) => e.type === "reasoning_chunk");
    expect(chunkEvents).toHaveLength(2);
    expect(chunkEvents[0]?.payload.content).toBe("Reasoning step 1");
    expect(chunkEvents[0]?.payload.index).toBe(0);
    expect(chunkEvents[0]?.payload.chunkType).toBe("thinking");
    expect(chunkEvents[1]?.payload.content).toBe("Reasoning step 2");
    expect(chunkEvents[1]?.payload.index).toBe(1);
    expect(chunkEvents[1]?.payload.chunkType).toBe("thinking");
  });

  it("calls batchEmit for reasoning chunks instead of individual emit when observer supports it", async () => {
    const emitTypes: string[] = [];
    const batchedEvents: AgentEvent[][] = [];

    const batchObserver: Observer = {
      async emit(event) {
        emitTypes.push(event.type);
      },
      async batchEmit(events) {
        batchedEvents.push([...events]);
      }
    };

    const streamingPlanner: Planner = {
      async plan(_ctx, onChunk) {
        onChunk?.({ type: "thinking", content: "chunk-a", index: 0 });
        onChunk?.({ type: "thinking", content: "chunk-b", index: 1 });
        return finalAnswerAction("action-1", "done");
      }
    };

    const engine = new AgentEngine({
      planner: streamingPlanner,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: [] }),
      stateStore: new InMemoryStateStore({
        clock: fixedClock(),
        idGenerator: createIncrementingIdGenerator("e")
      }),
      observer: batchObserver,
      clock: fixedClock(),
      idGenerator: createIncrementingIdGenerator("ev")
    });

    await engine.run({ agent: baseAgent({ tools: [] }), task: baseTask(), host: baseHost() });

    // batchEmit received the chunks as one batch
    expect(batchedEvents).toHaveLength(1);
    expect(batchedEvents[0]).toHaveLength(2);
    expect(batchedEvents[0]?.[0]?.type).toBe("reasoning_chunk");
    expect(batchedEvents[0]?.[1]?.type).toBe("reasoning_chunk");

    // emit was NOT called for reasoning_chunk events (batchEmit took them)
    expect(emitTypes.filter((t) => t === "reasoning_chunk")).toHaveLength(0);
  });

  it("enriches all emitted events with root-level agentId, taskId, and step", async () => {
    const events: import("../index.js").AgentEvent[] = [];
    const observer: import("../index.js").Observer = {
      async emit(event) {
        events.push(event);
      }
    };

    const streamingPlanner: import("../index.js").Planner = {
      async plan(_ctx, onChunk) {
        onChunk?.({ type: "thinking", content: "chunk-1", index: 0 });
        return finalAnswerAction("action-1", "done");
      }
    };

    const engine = new AgentEngine({
      planner: streamingPlanner,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: [] })
    });

    const agent = baseAgent({ id: "agent-id-123", tools: [] });
    const task = baseTask({ id: "task-id-456" });
    const host = baseHost();

    // Pass observer as run-level to ensure enrichment is applied by AgentEngine
    await engine.run({ agent, task, host, observer });

    expect(events.length).toBeGreaterThan(0);

    for (const event of events) {
      expect(event.agentId).toBe("agent-id-123");
      expect(event.taskId).toBe("task-id-456");

      if (event.type === "reasoning_chunk") {
        expect(event.step).toBe(0);
      }
    }

    const taskStarted = events.find((e) => e.type === "task_started");
    expect(taskStarted?.agentId).toBe("agent-id-123");
    expect(taskStarted?.taskId).toBe("task-id-456");

    const chunk = events.find((e) => e.type === "reasoning_chunk");
    expect(chunk?.agentId).toBe("agent-id-123");
    expect(chunk?.taskId).toBe("task-id-456");
    expect(chunk?.step).toBe(0);

    const actionSelected = events.find((e) => e.type === "action_selected");
    expect(actionSelected?.agentId).toBe("agent-id-123");
    expect(actionSelected?.taskId).toBe("task-id-456");
  });

  it("records thought actions without executing, counting steps, or stopping", async () => {
    const registry = new ToolRegistry();
    registerEchoTool(registry);
    const { engine, planner } = await createSubject({
      registry,
      actions: [
        {
          id: "thought-1",
          type: "thought",
          content: "I should call the echo tool first",
          createdAt: NOW
        } satisfies ThoughtAction,
        toolCallAction("action-1", "echo", { text: "hello" }),
        finalAnswerAction("action-2", "done")
      ]
    });

    const result = await engine.run({
      agent: baseAgent({ tools: ["echo"] }),
      task: baseTask(),
      host: baseHost()
    });

    expect(result.status).toBe("completed");
    // thought + tool_call + final_answer = 3 actions in state
    expect(result.state.actions).toHaveLength(3);
    expect(result.state.actions[0]?.type).toBe("thought");
    expect(result.state.actions[1]?.type).toBe("tool_call");
    // thought does not count as a step — only the tool call does
    expect(result.state.step).toBe(1);
    // planner was called 3 times: once returning thought, once tool_call, once final_answer
    expect(planner.contexts).toHaveLength(3);
  });

  it("uses planStream when available, emitting chunks and executing the yielded action", async () => {
    const streamingPlanner: Planner = {
      plan: async () => finalAnswerAction("fallback", "should not reach"),
      async *planStream(_ctx) {
        yield { type: "thinking" as const, content: "step-1", index: 0 };
        yield { type: "thinking" as const, content: "step-2", index: 1 };
        yield finalAnswerAction("action-ps", "from-stream");
      }
    };

    const observer = new InMemoryObserver();
    const engine = new AgentEngine({
      planner: streamingPlanner,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: [] }),
      stateStore: new InMemoryStateStore({
        clock: fixedClock(),
        idGenerator: createIncrementingIdGenerator("e")
      }),
      observer,
      clock: fixedClock(),
      idGenerator: createIncrementingIdGenerator("ev")
    });

    const result = await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost()
    });
    expect(result.status).toBe("completed");
    if (result.status !== "completed") throw new Error("expected completed");
    expect(result.output).toBe("from-stream");

    const chunks = observer.events.filter((e) => e.type === "reasoning_chunk");
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.payload.content).toBe("step-1");
    expect(chunks[1]?.payload.content).toBe("step-2");
  });

  it("fails the run when planStream ends without an Action", async () => {
    const emptyStreamPlanner: Planner = {
      plan: async () => finalAnswerAction("fallback", "x"),
      async *planStream() {
        yield { type: "thinking" as const, content: "thinking...", index: 0 };
        // deliberately does NOT yield an Action
      }
    };

    const engine = new AgentEngine({
      planner: emptyStreamPlanner,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: [] }),
      stateStore: new InMemoryStateStore({
        clock: fixedClock(),
        idGenerator: createIncrementingIdGenerator("e")
      }),
      clock: fixedClock(),
      idGenerator: createIncrementingIdGenerator("ev")
    });

    const result = await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost()
    });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") throw new Error("expected failed");
    expect(result.error).toContain("planStream");
  });

  it("executes approved spawn_subagent actions without replanning", async () => {
    const observation: Observation = {
      id: "observation-subagent-approved",
      actionId: "action-1",
      success: true,
      result: {
        status: "completed",
        output: "approved child"
      },
      startedAt: NOW,
      completedAt: NOW
    };
    const calls: string[] = [];
    const delegationManager: DelegationManager = {
      execute: async (input) => {
        calls.push(input.action.id);
        return observation;
      }
    };
    const { engine } = await createSubject({
      actions: [spawnSubagentAction("action-1")],
      policy: new BasicPolicy({
        maxSteps: 5,
        allowedTools: ["echo"],
        maxChildRuns: 1,
        maxDelegationDepth: 1,
        requireApprovalForDelegation: true
      }),
      delegationManager
    });

    const waiting = await engine.run({
      agent: baseAgent({ tools: ["echo"] }),
      task: baseTask(),
      host: baseHost()
    });
    expect(waiting.status).toBe("waiting_for_approval");
    if (waiting.status !== "waiting_for_approval") {
      throw new Error(`Expected waiting_for_approval, got ${waiting.status}`);
    }

    const approved = await engine.resolveApproval({
      agent: baseAgent({ tools: ["echo"] }),
      task: baseTask(),
      host: baseHost(),
      runId: waiting.state.runId,
      approvalId: waiting.approvalRequest.id,
      decision: "approved",
      approver: {
        id: "user-1",
        type: "user",
        tenantId: "tenant-1"
      }
    });

    expectStepCompleted(approved);
    expect(calls).toEqual(["action-1"]);
    expect(approved.state.observations).toEqual([observation]);
    expect(approved.state.toolCallCount).toBe(0);
  });
});

function thoughtAction(id: string, content = "thinking"): Action {
  return {
    id,
    type: "thought",
    content,
    createdAt: NOW
  };
}

// A planner that emits an unbounded stream of thought actions, then a final
// answer if it is ever reached. Used to prove the kernel bounds non-progress.
class ThoughtLoopPlanner implements Planner {
  calls = 0;
  async plan(): Promise<Action> {
    this.calls += 1;
    return thoughtAction(`thought-${this.calls}`);
  }
}

function advancingClock(stepMs: number, start = NOW): Clock {
  let current = Date.parse(start);
  return {
    now: () => {
      const value = new Date(current).toISOString();
      current += stepMs;
      return value;
    }
  };
}

describe("RunBudget (governed autonomy loop)", () => {
  it("stops a thought-only planner when maxIterations is reached", async () => {
    const planner = new ThoughtLoopPlanner();
    const engine = createAgentEngine({
      planner,
      policy: new BasicPolicy({ maxSteps: 100, allowedTools: [] }),
      stateStore: new InMemoryStateStore({ clock: fixedClock() }),
      clock: fixedClock()
    });

    const result = await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost(),
      budget: { maxIterations: 3 }
    });

    expect(result.status).toBe("stopped");
    if (result.status === "stopped") {
      expect(result.reason).toContain("budget_exhausted");
      expect(result.reason).toContain("max_iterations");
    }
    expect(result.state.step).toBe(0);
    // iterations are derived from recorded actions, one per planning round.
    expect(result.state.actions).toHaveLength(3);
    // The planner planned exactly maxIterations rounds, never the (N+1)th.
    expect(planner.calls).toBe(3);
  });

  it("enforces a kernel-default iteration ceiling even when no budget is configured", async () => {
    // Safety-capped so a missing ceiling fails as "exceeded safety cap" instead
    // of hanging the suite. With the kernel default applied it stops well before.
    class BoundedThoughtPlanner implements Planner {
      calls = 0;
      constructor(private readonly safetyCap: number) {}
      async plan(): Promise<Action> {
        this.calls += 1;
        if (this.calls > this.safetyCap) {
          throw new Error("planner exceeded safety cap");
        }
        return thoughtAction(`thought-${this.calls}`);
      }
    }

    const planner = new BoundedThoughtPlanner(50);
    const engine = createAgentEngine({
      planner,
      policy: new BasicPolicy({ maxSteps: 100, allowedTools: [] }),
      stateStore: new InMemoryStateStore({ clock: fixedClock() }),
      clock: fixedClock(),
      // Tighten the built-in safety ceiling so the test is fast and deterministic.
      defaultMaxIterations: 5
    });

    const result = await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost()
      // No `budget` and no `runBudget`: the kernel must still bound the loop.
    });

    expect(result.status).toBe("stopped");
    if (result.status === "stopped") {
      expect(result.reason).toContain("budget_exhausted");
      expect(result.reason).toContain("max_iterations");
    }
    expect(planner.calls).toBe(5);
  });

  it("stops at the loop boundary when the run is aborted between steps", async () => {
    const controller = new AbortController();
    // Aborts during its first planning round; the loop must detect the abort at
    // the next boundary and stop instead of planning again.
    class AbortingPlanner implements Planner {
      calls = 0;
      async plan(): Promise<Action> {
        this.calls += 1;
        controller.abort();
        return thoughtAction(`t-${this.calls}`);
      }
    }

    const planner = new AbortingPlanner();
    const engine = createAgentEngine({
      planner,
      policy: new BasicPolicy({ maxSteps: 100, allowedTools: [] }),
      stateStore: new InMemoryStateStore({ clock: fixedClock() }),
      clock: fixedClock()
    });

    const result = await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost(),
      runtime: { abortSignal: controller.signal }
    });

    expect(result.status).toBe("stopped");
    if (result.status === "stopped") {
      expect(result.reason).toContain("aborted");
    }
    // Planned exactly once: the second iteration short-circuited on the signal.
    expect(planner.calls).toBe(1);
  });

  it("emits a budget_exhausted event before stopping", async () => {
    const observer = new InMemoryObserver();
    const engine = createAgentEngine({
      planner: new ThoughtLoopPlanner(),
      policy: new BasicPolicy({ maxSteps: 100, allowedTools: [] }),
      stateStore: new InMemoryStateStore({ clock: fixedClock() }),
      observer,
      clock: fixedClock()
    });

    await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost(),
      budget: { maxIterations: 2 }
    });

    const budgetEvents = observer.events.filter((e) => e.type === "budget_exhausted");
    expect(budgetEvents).toHaveLength(1);
    expect(budgetEvents[0]?.payload.budget).toBe("max_iterations");
  });

  it("stops on maxConsecutiveNonProgress but resets the counter after a real tool observation", async () => {
    // thought, thought, tool_call (resets), thought, thought, thought (3rd consecutive -> stop)
    const registry = new ToolRegistry();
    let echoCalls = 0;
    registerEchoTool(registry, () => {
      echoCalls += 1;
    });
    const planner = new FakePlanner([
      thoughtAction("t1"),
      thoughtAction("t2"),
      toolCallAction("call-1"),
      thoughtAction("t3"),
      thoughtAction("t4"),
      thoughtAction("t5"),
      finalAnswerAction("final", "should never reach")
    ]);
    const engine = createAgentEngine({
      planner,
      policy: new BasicPolicy({ maxSteps: 100, allowedTools: ["echo"] }),
      stateStore: new InMemoryStateStore({ clock: fixedClock() }),
      toolRegistry: registry,
      clock: fixedClock()
    });

    const result = await engine.run({
      agent: baseAgent({ tools: ["echo"] }),
      task: baseTask(),
      host: baseHost(),
      budget: { maxConsecutiveNonProgress: 3 }
    });

    expect(result.status).toBe("stopped");
    if (result.status === "stopped") {
      expect(result.reason).toContain("max_consecutive_non_progress");
    }
    // The tool ran (proving the first two thoughts did not trip the limit).
    expect(echoCalls).toBe(1);
  });

  it("stops when maxToolCalls is reached", async () => {
    const registry = new ToolRegistry();
    registerEchoTool(registry);
    const planner = new FakePlanner([
      toolCallAction("c1"),
      toolCallAction("c2"),
      toolCallAction("c3"),
      finalAnswerAction("final", "unreached")
    ]);
    const engine = createAgentEngine({
      planner,
      policy: new BasicPolicy({ maxSteps: 100, allowedTools: ["echo"] }),
      stateStore: new InMemoryStateStore({ clock: fixedClock() }),
      toolRegistry: registry,
      clock: fixedClock()
    });

    const result = await engine.run({
      agent: baseAgent({ tools: ["echo"] }),
      task: baseTask(),
      host: baseHost(),
      budget: { maxToolCalls: 2 }
    });

    expect(result.status).toBe("stopped");
    if (result.status === "stopped") {
      expect(result.reason).toContain("max_tool_calls");
    }
    expect(result.state.toolCallCount).toBe(2);
  });

  it("stops when the wall-clock deadline is exceeded", async () => {
    const clock = advancingClock(1000); // each now() call advances 1s
    const engine = createAgentEngine({
      planner: new ThoughtLoopPlanner(),
      policy: new BasicPolicy({ maxSteps: 100, allowedTools: [] }),
      stateStore: new InMemoryStateStore({ clock }),
      clock
    });

    const result = await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost(),
      budget: { maxWallClockMs: 3000 }
    });

    expect(result.status).toBe("stopped");
    if (result.status === "stopped") {
      expect(result.reason).toContain("max_wall_clock_ms");
    }
  });

  it("derives the iteration count from durable state across step() and resume", async () => {
    const engine = createAgentEngine({
      planner: new ThoughtLoopPlanner(),
      policy: new BasicPolicy({ maxSteps: 100, allowedTools: [] }),
      stateStore: new InMemoryStateStore({ clock: fixedClock() }),
      clock: fixedClock()
    });

    const first = await engine.step({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost(),
      budget: { maxIterations: 3 }
    });
    expect(first.status).toBe("step_completed");
    expect(first.state.actions).toHaveLength(1);
    const runId = first.state.runId;

    const second = await engine.step({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost(),
      runId,
      budget: { maxIterations: 3 }
    });
    expect(second.status).toBe("step_completed");
    expect(second.state.actions).toHaveLength(2);

    // resume() should continue counting and eventually stop at the budget.
    const resumed = await engine.resume({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost(),
      runId,
      budget: { maxIterations: 3 }
    });
    expect(resumed.status).toBe("stopped");
    expect(resumed.state.actions).toHaveLength(3);
  });

  it("runs normally to completion when within budget", async () => {
    const registry = new ToolRegistry();
    registerEchoTool(registry);
    const planner = new FakePlanner([toolCallAction("c1"), finalAnswerAction("final", "done")]);
    const engine = createAgentEngine({
      planner,
      policy: new BasicPolicy({ maxSteps: 100, allowedTools: ["echo"] }),
      stateStore: new InMemoryStateStore({ clock: fixedClock() }),
      toolRegistry: registry,
      clock: fixedClock()
    });

    const result = await engine.run({
      agent: baseAgent({ tools: ["echo"] }),
      task: baseTask(),
      host: baseHost(),
      budget: { maxIterations: 10, maxToolCalls: 10 }
    });

    expect(result.status).toBe("completed");
    if (result.status === "completed") {
      expect(result.output).toBe("done");
    }
  });
});

function pushGoalAction(id: string, goal: string, parentGoalId?: string): Action {
  return {
    id,
    type: "push_goal",
    goal,
    ...(parentGoalId !== undefined ? { parentGoalId } : {}),
    createdAt: NOW
  };
}

function completeGoalAction(id: string, goalId: string): Action {
  return { id, type: "complete_goal", goalId, createdAt: NOW };
}

describe("approval provider sync (O5)", () => {
  it("notifies the approval provider when the runtime resolves an approval", async () => {
    const store = new InMemoryStateStore({
      clock: fixedClock(),
      idGenerator: createIncrementingIdGenerator("run")
    });
    const registry = new ToolRegistry();
    registerEmailTool(registry, () => {});
    const approvals = new InMemoryApprovalStore({ clock: () => NOW });
    const engine = new AgentEngine({
      planner: new RecordingPlanner([
        toolCallAction("a1", "send_email", { to: "x@example.com", body: "y" })
      ]),
      policy: new BasicPolicy({
        maxSteps: 5,
        allowedTools: ["send_email"],
        requireApprovalForTools: ["send_email"]
      }),
      stateStore: store,
      toolRegistry: registry,
      approvalProvider: approvals,
      clock: fixedClock(),
      idGenerator: createIncrementingIdGenerator("event")
    });
    const input = {
      agent: baseAgent({ tools: ["send_email"] }),
      task: baseTask(),
      host: baseHost()
    };

    const waiting = await engine.run(input);
    if (waiting.status !== "waiting_for_approval") {
      throw new Error(`expected waiting_for_approval, got ${waiting.status}`);
    }
    expect(await approvals.pending(waiting.approvalRequest.id)).toBeDefined();

    await engine.resolveApproval({
      ...input,
      runId: waiting.state.runId,
      approvalId: waiting.approvalRequest.id,
      decision: "approved",
      approver: { id: "approver-1", type: "user", tenantId: "tenant-1" }
    });

    // The provider ledger is now in sync with the authoritative state.
    const resolution = await approvals.resolution(waiting.approvalRequest.id);
    expect(resolution?.decision).toBe("approved");
    expect(resolution?.approver.id).toBe("approver-1");
    expect(await approvals.pending(waiting.approvalRequest.id)).toBeUndefined();
  });
});

describe("Goal stack (Module C)", () => {
  it("records goal actions without consuming a step and exposes derived goals on context", async () => {
    const planner = new RecordingPlanner([
      pushGoalAction("g1", "research topic"),
      pushGoalAction("g2", "draft summary", "g1"),
      completeGoalAction("c1", "g2"),
      finalAnswerAction("final", "done")
    ]);
    const engine = createAgentEngine({
      planner,
      policy: new BasicPolicy({ maxSteps: 10, allowedTools: [] }),
      stateStore: new InMemoryStateStore({ clock: fixedClock() }),
      clock: fixedClock()
    });

    const result = await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost()
    });

    expect(result.status).toBe("completed");
    // Goal actions are planning-only: no tool steps consumed.
    expect(result.state.step).toBe(0);

    // The final planning round sees the derived goal stack (g2 completed under g1).
    const lastContext = planner.contexts.at(-1)!;
    expect(lastContext.goals).toEqual([
      { id: "g1", statement: "research topic", status: "open" },
      { id: "g2", statement: "draft summary", parentGoalId: "g1", status: "completed" }
    ]);
  });

  it("stops the run when maxGoalDepth open goals are exceeded", async () => {
    const planner = new RecordingPlanner([
      pushGoalAction("g1", "a"),
      pushGoalAction("g2", "b"),
      pushGoalAction("g3", "c"),
      finalAnswerAction("final", "unreached")
    ]);
    const engine = createAgentEngine({
      planner,
      policy: new BasicPolicy({ maxSteps: 10, allowedTools: [] }),
      stateStore: new InMemoryStateStore({ clock: fixedClock() }),
      clock: fixedClock()
    });

    const result = await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost(),
      budget: { maxGoalDepth: 2 }
    });

    expect(result.status).toBe("stopped");
    if (result.status === "stopped") {
      expect(result.reason).toContain("max_goal_depth");
    }
  });
});

// A planner that yields a queue of plans, where each plan is either a single
// Action or an Action[] batch.
class BatchPlanner implements Planner {
  readonly #plans: Array<Action | Action[]>;
  constructor(plans: Array<Action | Action[]>) {
    this.#plans = plans.map((plan) => structuredClone(plan));
  }
  async plan(): Promise<Action> {
    const next = this.#plans.shift();
    if (next === undefined) {
      throw new Error("BatchPlanner exhausted");
    }
    return next as Action;
  }
}

describe("Action batching (parallel tool calls per round)", () => {
  it("executes a batch of parallel tool calls in one planning round", async () => {
    const registry = new ToolRegistry();
    const executed: string[] = [];
    registry.register({
      name: "echo",
      description: "echo",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false
      },
      sideEffectLevel: "none",
      requiredScopes: [],
      concurrencySafe: true,
      execute: async (args) => {
        executed.push(args.text as string);
        return { echoed: args.text as string };
      }
    });

    const planner = new BatchPlanner([
      [toolCallAction("t-1", "echo", { text: "a" }), toolCallAction("t-2", "echo", { text: "b" })],
      finalAnswerAction("f-1", "done")
    ]);

    const engine = createAgentEngine({
      planner,
      policy: new BasicPolicy({ maxSteps: 10, allowedTools: ["echo"] }),
      toolRegistry: registry,
      stateStore: new InMemoryStateStore({ clock: fixedClock() }),
      clock: fixedClock()
    });

    const result = await engine.run({
      agent: baseAgent({ tools: ["echo"] }),
      task: baseTask(),
      host: baseHost()
    });

    expect(result.status).toBe("completed");
    expect(executed.sort()).toEqual(["a", "b"]);
    expect(result.state.observations).toHaveLength(2);
    expect(result.state.actions.filter((a) => a.type === "tool_call")).toHaveLength(2);
    expect(result.state.toolCallCount).toBe(2);
    // two tool actions + one final_answer = step advanced by the two tool calls
    expect(result.state.step).toBe(2);
  });

  it("records an observation and per-action events for every action in the batch", async () => {
    const registry = new ToolRegistry();
    registerEchoTool(registry);
    const observer = new InMemoryObserver();

    const planner = new BatchPlanner([
      [toolCallAction("t-1", "echo", { text: "a" }), toolCallAction("t-2", "echo", { text: "b" })],
      finalAnswerAction("f-1", "done")
    ]);

    const engine = createAgentEngine({
      planner,
      policy: new BasicPolicy({ maxSteps: 10, allowedTools: ["echo"] }),
      toolRegistry: registry,
      stateStore: new InMemoryStateStore({ clock: fixedClock() }),
      observer,
      clock: fixedClock()
    });

    await engine.run({
      agent: baseAgent({ tools: ["echo"] }),
      task: baseTask(),
      host: baseHost()
    });

    const actionSelected = observer.events.filter((e) => e.type === "action_selected");
    const toolCompleted = observer.events.filter((e) => e.type === "tool_completed");
    const observationRecorded = observer.events.filter((e) => e.type === "observation_recorded");
    // 2 batched tool actions + 1 final answer
    expect(actionSelected).toHaveLength(3);
    expect(toolCompleted).toHaveLength(2);
    expect(observationRecorded).toHaveLength(2);
  });

  it("fails a batch that mixes in a non-tool action", async () => {
    const registry = new ToolRegistry();
    registerEchoTool(registry);

    const planner = new BatchPlanner([
      [toolCallAction("t-1", "echo", { text: "a" }), finalAnswerAction("f-1", "done")]
    ]);

    const engine = createAgentEngine({
      planner,
      policy: new BasicPolicy({ maxSteps: 10, allowedTools: ["echo"] }),
      toolRegistry: registry,
      stateStore: new InMemoryStateStore({ clock: fixedClock() }),
      clock: fixedClock()
    });

    const result = await engine.run({
      agent: baseAgent({ tools: ["echo"] }),
      task: baseTask(),
      host: baseHost()
    });

    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.error).toContain("invalid_action_batch");
    }
  });

  it("fails a batch when any action is policy-denied, executing none", async () => {
    const registry = new ToolRegistry();
    const executed: string[] = [];
    registry.register({
      name: "echo",
      description: "echo",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false
      },
      sideEffectLevel: "none",
      requiredScopes: [],
      concurrencySafe: true,
      execute: async (args) => {
        executed.push(args.text as string);
        return { ok: true };
      }
    });

    const planner = new BatchPlanner([
      [
        toolCallAction("t-1", "echo", { text: "a" }),
        toolCallAction("t-2", "forbidden", { text: "b" })
      ]
    ]);

    const engine = createAgentEngine({
      planner,
      // only "echo" is allowed; "forbidden" is denied
      policy: new BasicPolicy({ maxSteps: 10, allowedTools: ["echo"] }),
      toolRegistry: registry,
      stateStore: new InMemoryStateStore({ clock: fixedClock() }),
      clock: fixedClock()
    });

    const result = await engine.run({
      agent: baseAgent({ tools: ["echo", "forbidden"] }),
      task: baseTask(),
      host: baseHost()
    });

    expect(result.status).toBe("failed");
    // No partial execution: the allowed action must NOT have run.
    expect(executed).toEqual([]);
  });
});
