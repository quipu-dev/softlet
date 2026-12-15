import { describe, expect, it } from "vitest";
import { incrementalIds, recordingObserver, type RecordingObserver } from "./test-helpers.js";
import {
  AgentEngine,
  BasicPolicy,
  InMemoryStateStore,
  ToolRegistry,
  createAgentEngine,
  type Action,
  type Agent,
  type AgentContext,
  type AgentEvent,
  type AgentKernelError,
  type AgentResult,
  type AgentState,
  type Clock,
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
  type ToolDefinition
} from "./index.js";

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




/** A round that is neither terminal nor a real tool: policy denies it, the loop continues. */
function neutralAction(id: string): Action {
  return {
    id,
    type: "tool_call",
    toolName: "nope",
    arguments: {},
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
  registry?: ToolRegistry;
  store?: InMemoryStateStore;
  observer?: RecordingObserver;
}): Promise<{
  engine: AgentEngine;
  planner: RecordingPlanner;
  store: InMemoryStateStore;
  observer: RecordingObserver;
  registry: ToolRegistry;
}> {
  const observer = options.observer ?? recordingObserver();
  const store =
    options.store ??
    new InMemoryStateStore({
      observer,
      clock: fixedClock(),
      idGenerator: incrementalIds("run")
    });
  const registry = options.registry ?? new ToolRegistry();
  const planner = new RecordingPlanner(options.actions);
  const engine = new AgentEngine({
    planner,
    policy:
      options.policy ?? new BasicPolicy({ maxSteps: 5, allowedTools: ["echo", "send_email"] }),
    stateStore: store,
    toolRegistry: registry,
    clock: fixedClock(),
    idGenerator: incrementalIds("event")
  });

  return { engine, planner, store, observer, registry };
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

  it("does not revive a terminal run just to reconcile its tool tail", async () => {
    const registry = new ToolRegistry();
    registerEchoTool(registry);
    const store = new InMemoryStateStore({ clock: fixedClock() });
    let planned = 0;
    const planner: Planner = {
      async plan() {
        planned += 1;
        return finalAnswerAction("unexpected", "should not plan");
      }
    };
    const engine = createAgentEngine({
      planner,
      policy: new BasicPolicy({ maxSteps: 5, allowedTools: ["echo"] }),
      toolRegistry: registry,
      stateStore: store,
      clock: fixedClock()
    });
    const input = { agent: baseAgent({ tools: ["echo"] }), task: baseTask(), host: baseHost() };
    const initial = await store.create({ agent: input.agent, task: input.task, host: input.host });
    const stopped = await store.save({
      ...initial,
      status: "stopped",
      actions: [toolCallAction("pending-action", "echo", { text: "once" })]
    });
    const result = await engine.resume({ ...input, runId: stopped.runId });
    expect(result.status).toBe("stopped");
    expect(planned).toBe(0);
    await expect(store.load(stopped.runId)).resolves.toMatchObject({
      status: "stopped",
      observations: []
    });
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
          idGenerator: incrementalIds(`${method}-${scenario.label}`)
        });
        const engine = new AgentEngine({
          planner: new RecordingPlanner([finalAnswerAction("action-1", "unused")]),
          policy: new BasicPolicy({ maxSteps: 5, allowedTools: [] }),
          stateStore: store,
          clock: fixedClock(),
          idGenerator: incrementalIds("event")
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
    const engineObserver = recordingObserver();
    const store = new InMemoryStateStore({
      clock: fixedClock(),
      idGenerator: incrementalIds("run")
    });
    const engine = new AgentEngine({
      planner: new RecordingPlanner([finalAnswerAction("action-1", "Done")]),
      policy: new BasicPolicy({ maxSteps: 5, allowedTools: [] }),
      stateStore: store,
      observer: engineObserver,
      clock: fixedClock(),
      idGenerator: incrementalIds("event")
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
      idGenerator: incrementalIds("run")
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
    const observer = recordingObserver();
    const engine = new AgentEngine({
      planner: new RecordingPlanner([finalAnswerAction("action-1", "Done")]),
      policy: new BasicPolicy({ maxSteps: 5, allowedTools: [] }),
      stateStore: store,
      observer,
      clock: fixedClock(),
      idGenerator: incrementalIds("event")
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
        idGenerator: incrementalIds("run")
      }),
      observer: {
        emit: async () => {
          throw new Error("observer down");
        }
      },
      clock: fixedClock(),
      idGenerator: incrementalIds("event")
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
      actions: []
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



  it("converts non-error planner failures into failed results", async () => {
    const engine = new AgentEngine({
      planner: {
        plan: async () => {
          throw "planner unavailable";
        }
      },
      policy: new BasicPolicy({ maxSteps: 5, allowedTools: [] }),
      clock: fixedClock(),
      idGenerator: incrementalIds("event")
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
      idGenerator: incrementalIds("event")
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
    const engine = createAgentEngine({
      planner: { plan: async () => finalAnswerAction("action-1", "Fake done") },
      policy: new BasicPolicy({ maxSteps: 5, allowedTools: [] }),
      clock: fixedClock(),
      idGenerator: incrementalIds("event")
    });

    const result = await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost()
    });

    expect(engine).toBeInstanceOf(AgentEngine);
    expectCompleted(result);
    expect(result.output).toBe("Fake done");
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

    const observer = recordingObserver();
    const engine = new AgentEngine({
      planner: streamingPlanner,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: [] }),
      stateStore: new InMemoryStateStore({
        clock: fixedClock(),
        idGenerator: incrementalIds("e")
      }),
      observer,
      clock: fixedClock(),
      idGenerator: incrementalIds("ev")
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
        idGenerator: incrementalIds("e")
      }),
      observer: batchObserver,
      clock: fixedClock(),
      idGenerator: incrementalIds("ev")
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
    const events: import("./index.js").AgentEvent[] = [];
    const observer: import("./index.js").Observer = {
      async emit(event) {
        events.push(event);
      }
    };

    const streamingPlanner: import("./index.js").Planner = {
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


  it("uses planStream when available, emitting chunks and executing the yielded action", async () => {
    const streamingPlanner: Planner = {
      plan: async () => finalAnswerAction("fallback", "should not reach"),
      async *planStream(_ctx) {
        yield { type: "thinking" as const, content: "step-1", index: 0 };
        yield { type: "thinking" as const, content: "step-2", index: 1 };
        yield finalAnswerAction("action-ps", "from-stream");
      }
    };

    const observer = recordingObserver();
    const engine = new AgentEngine({
      planner: streamingPlanner,
      policy: new BasicPolicy({ maxSteps: 3, allowedTools: [] }),
      stateStore: new InMemoryStateStore({
        clock: fixedClock(),
        idGenerator: incrementalIds("e")
      }),
      observer,
      clock: fixedClock(),
      idGenerator: incrementalIds("ev")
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
        idGenerator: incrementalIds("e")
      }),
      clock: fixedClock(),
      idGenerator: incrementalIds("ev")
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

});


// A planner that emits an unbounded stream of thought actions, then a final
// answer if it is ever reached. Used to prove the kernel bounds non-progress.
class ThoughtLoopPlanner implements Planner {
  calls = 0;
  async plan(): Promise<Action> {
    this.calls += 1;
    return neutralAction(`thought-${this.calls}`);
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

describe("iteration ceiling and abort", () => {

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
        return neutralAction(`thought-${this.calls}`);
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
      expect(result.reason).toContain("iterations");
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
        return neutralAction(`t-${this.calls}`);
      }
    }

    const planner = new AbortingPlanner();
    const observer = recordingObserver();
    const engine = createAgentEngine({
      planner,
      policy: new BasicPolicy({ maxSteps: 100, allowedTools: [] }),
      stateStore: new InMemoryStateStore({ clock: fixedClock() }),
      observer,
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
    // Planned exactly once, and the action returned by that round was not
    // dispatched after the stop request.
    expect(planner.calls).toBe(1);
    expect(observer.events.some((event) => event.type === "action_selected")).toBe(false);
  });

  it("records an abort exception as stopped rather than failed", async () => {
    const controller = new AbortController();
    class ThrowingAbortPlanner implements Planner {
      async plan(): Promise<Action> {
        controller.abort();
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      }
    }
    const engine = createAgentEngine({
      planner: new ThrowingAbortPlanner(),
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
    if (result.status === "stopped") expect(result.reason).toContain("aborted");
  });

  it("emits a budget_exhausted event before stopping", async () => {
    const observer = recordingObserver();
    const engine = createAgentEngine({
      planner: new ThoughtLoopPlanner(),
      policy: new BasicPolicy({ maxSteps: 100, allowedTools: [] }),
      stateStore: new InMemoryStateStore({ clock: fixedClock() }),
      observer,
      clock: fixedClock(),
      defaultMaxIterations: 2
    });

    await engine.run({
      agent: baseAgent({ tools: [] }),
      task: baseTask(),
      host: baseHost()
    });

    const budgetEvents = observer.events.filter((e) => e.type === "budget_exhausted");
    expect(budgetEvents).toHaveLength(1);
    expect(budgetEvents[0]?.payload.budget).toBe("iterations");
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

  it("does not let a batch walk past maxSteps", async () => {
    const registry = new ToolRegistry();
    let executed = 0;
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
      execute: async (args) => {
        executed += 1;
        return { echoed: args.text as string };
      }
    });
    const planner = new BatchPlanner([
      [toolCallAction("b-1", "echo", { text: "a" }), toolCallAction("b-2", "echo", { text: "b" })],
      finalAnswerAction("f-1", "done")
    ]);
    const engine = createAgentEngine({
      planner,
      policy: new BasicPolicy({ maxSteps: 1, allowedTools: ["echo"] }),
      toolRegistry: registry,
      stateStore: new InMemoryStateStore({ clock: fixedClock() }),
      clock: fixedClock()
    });
    const result = await engine.run({
      agent: baseAgent({ tools: ["echo"] }),
      task: baseTask(),
      host: baseHost()
    });
    expect(result.status).toBe("stopped");
    expect(executed).toBe(0);
  });

  it("records an observation and per-action events for every action in the batch", async () => {
    const registry = new ToolRegistry();
    registerEchoTool(registry);
    const observer = recordingObserver();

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
