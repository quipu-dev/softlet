// Modified from @agentic-kernel/core 0.9.0: trimmed for this cell (ADR-SSF2QWMF).
import {
  isTerminalStatus,
  type Action,
  type Agent,
  type AgentEvent,
  type AgentResult,
  type AgentState,
  type ExecutionLogEntry,
  type HostContext,
  type JsonObject,
  type Message,
  type Observation,
  type PlannerChunk,
  type PolicyDecision,
  type Principal,
  type RuntimeControl,
  type Task,
  type TokenUsage,
  type ToolCallAction
} from "./contracts.js";
import { ContextBuilder } from "./context.js";
import { AgentKernelError } from "./errors.js";
import type { Clock, IdGenerator } from "./ids.js";
import { createDefaultClock, createRandomIdGenerator } from "./ids.js";
import type { MemoryManager } from "./memory.js";
import type { Observer } from "./observer.js";
import type { Planner } from "./planner.js";
import type { PolicyManager } from "./policy.js";
import { InMemoryStateStore, type CreateStateInput, type StateStore } from "./state.js";
import { ToolRegistry, ToolScheduler, type SchemaValidator } from "./tools.js";

export type AgentRunInput = {
  agent: Agent;
  task: Task;
  host: HostContext;
  runtime?: RuntimeControl;
  observer?: Observer;
};

export type AgentStepInput = AgentRunInput & {
  runId?: string;
};

export type AgentResumeInput = AgentRunInput & {
  runId: string;
};

export type AgentStepCompletedResult = {
  status: "step_completed";
  state: AgentState;
};

export type AgentStepResult = AgentResult | AgentStepCompletedResult;

export type AgentEngineOptions = {
  planner: Planner;
  policy: PolicyManager;
  stateStore?: StateStore;
  memory?: MemoryManager;
  toolRegistry?: ToolRegistry;
  /**
   * Pluggable JSON-Schema validator for tool input/output. Defaults to an
   * eval-free validator that runs under strict CSP.
   */
  validator?: SchemaValidator;
  /**
   * Observer for runtime events. Emission ownership: the RUNTIME always emits
   * events (regardless of whether a custom `stateStore` is supplied). Do NOT
   * additionally wire this same observer into any store you pass in, or events
   * double-emit. Store-level observers are for STANDALONE store use only.
   */
  observer?: Observer;
  clock?: Clock;
  idGenerator?: IdGenerator;
  /**
   * How many recent actions/observations/messages the planner context carries.
   * Omitted keeps the kernel default (10). Hosts that send a complete message
   * history set this high enough to include every step of the run.
   */
  contextLimit?: number;
  /**
   * Hard upper bound on planning rounds applied to EVERY run as a last-resort
   * safety net. An unproductive planner must not be able to loop forever.
   * Defaults to {@link KERNEL_DEFAULT_MAX_ITERATIONS}.
   */
  defaultMaxIterations?: number;
};

/** Last-resort kernel iteration ceiling when a host configures no budget. */
export const KERNEL_DEFAULT_MAX_ITERATIONS = 1000;

/** The optional usage buckets a provider may report. */
type Bucket = "cacheReadTokens" | "cacheWriteTokens" | "uncachedInputTokens" | "reasoningTokens";

export class AgentEngine {
  readonly #planner: Planner;
  readonly #policy: PolicyManager;
  readonly #stateStore: StateStore;
  readonly #contextBuilder: ContextBuilder;
  readonly #toolScheduler: ToolScheduler;
  readonly #clock: Clock;
  readonly #idGenerator: IdGenerator;
  readonly #observer?: Observer;
  readonly #defaultMaxIterations: number;
  readonly #emitObserverDirectly: boolean;

  constructor(options: AgentEngineOptions) {
    const toolRegistry = options.toolRegistry ?? new ToolRegistry();

    this.#planner = options.planner;
    this.#policy = options.policy;
    this.#clock = options.clock ?? createDefaultClock();
    this.#idGenerator = options.idGenerator ?? createRandomIdGenerator("event");
    this.#observer = options.observer;
    this.#defaultMaxIterations = Math.max(
      1,
      Math.floor(options.defaultMaxIterations ?? KERNEL_DEFAULT_MAX_ITERATIONS)
    );
    // The runtime is the SOLE owner of observer emission. It never wires the
    // observer into the (default) store, so behavior does not silently flip based
    // on whether a custom store was supplied. Hosts must likewise NOT wire this
    // observer into any store they pass in, or events double-emit.
    this.#emitObserverDirectly = options.observer !== undefined;
    this.#stateStore = options.stateStore ?? new InMemoryStateStore({ clock: this.#clock });
    this.#contextBuilder = new ContextBuilder({
      memory: options.memory,
      tools: toolRegistry,
      policy: this.#policy,
      ...(options.contextLimit === undefined ? {} : { recentLimit: options.contextLimit })
    });
    this.#toolScheduler = new ToolScheduler({
      registry: toolRegistry,
      policy: this.#policy,
      clock: this.#clock,
      idGenerator: this.#idGenerator,
      validator: options.validator
    });
  }

  async run(input: AgentRunInput): Promise<AgentResult> {
    let state = await this.#createState(input);

    while (true) {
      const result = await this.#stepExisting(state, input);

      if (result.status !== "step_completed") {
        return result;
      }

      state = result.state;
    }
  }

  async step(input: AgentStepInput): Promise<AgentStepResult> {
    const state = input.runId
      ? await this.#loadBoundState(input.runId, input)
      : await this.#createState(input);

    return this.#stepExisting(state, input);
  }

  async resume(input: AgentResumeInput): Promise<AgentResult> {
    let state = await this.#loadBoundState(input.runId, input);
    // Reconciliation writes an observation and sets status back to running;
    // never revive a stopped/failed/completed run just to reconcile its tail.
    if (isTerminalStatus(state.status)) {
      return this.#resultForState(state) as AgentResult;
    }
    state = await this.#reconcileToolTail(state, input);

    while (true) {
      const result = await this.#stepExisting(state, input);
      if (result.status !== "step_completed") {
        return result;
      }

      state = result.state;
    }
  }

  async stop(runId: string, reason = "stopped"): Promise<AgentResult> {
    const state = await this.#stateStore.load(runId);
    if (isTerminalStatus(state.status)) {
      return this.#resultForState(state) as AgentResult;
    }

    // Note: stop() by ID doesn't have an input object.
    // It will only emit to the instance-level observer.
    const stopped = await this.#saveStatus(state, "stopped");

    // We pass a dummy input for stop() since we don't have the original run input.
    const dummyInput: AgentRunInput = {
      agent: { id: state.agentId } as Agent,
      task: { id: state.taskId } as Task,
      host: { tenantId: state.tenantId, workspaceId: state.workspaceId } as HostContext
    };

    await this.#appendEvent(stopped, dummyInput, "task_stopped", { reason });

    return {
      status: "stopped",
      reason,
      state: stopped
    };
  }

  async #createState(input: AgentRunInput): Promise<AgentState> {
    const state = await this.#stateStore.create({
      agent: input.agent,
      task: input.task,
      host: input.host
    });
    await this.#emitCreatedStateEvent(state, input);

    return state;
  }

  async #loadBoundState(runId: string, input: AgentRunInput): Promise<AgentState> {
    const state = await this.#stateStore.load(runId);
    assertRunContextMatches(state, input);

    return state;
  }

  async #stepExisting(initialState: AgentState, input: AgentRunInput): Promise<AgentStepResult> {
    let state = initialState;
    // Declared outside the try: a step that throws still spent a request, and
    // the reports collected before the throw have to be recorded.
    const usageReports: TokenUsage[] = [];

    if (state.status !== "running") {
      return this.#resultForState(state);
    }

    try {
      // Cooperative cancellation at the loop boundary. The tool executor honors
      // abort mid-call, but a planner/delegation-heavy loop would otherwise keep
      // planning after an abort; check before doing any more work this round.
      const aborted = abortReason(input.runtime?.abortSignal);
      if (aborted !== undefined) {
        return this.#stopState(state, input, aborted);
      }

      if (state.step >= this.#defaultMaxIterations) {
        await this.#appendEvent(state, input, "budget_exhausted", {
          budget: "iterations",
          iterations: state.actions.length,
          toolCallCount: state.toolCallCount,
          failureCount: state.failureCount
        });
        return this.#stopState(state, input, "budget_exhausted:iterations");
      }

      const context = await this.#contextBuilder.build({
        agent: input.agent,
        task: input.task,
        state,
        host: input.host
      });
      await this.#appendEvent(state, input, "context_built", {
        step: state.step,
        remainingSteps: context.budgets.remainingSteps,
        availableTools: context.availableTools.map((tool) => tool.name)
      });
      if (context.retrievedMemory.length > 0) {
        const memoryPayload = {
          count: context.retrievedMemory.length,
          memoryIds: context.retrievedMemory.map((item) => item.id),
          totalContentBytes: context.retrievedMemory.reduce(
            (sum, item) => sum + textBytes(item.content),
            0
          )
        };
        await this.#appendEvent(state, input, "memory_retrieved", memoryPayload);
        await this.#appendEvent(state, input, "memory_injected", {
          ...memoryPayload,
          target: "planner_context"
        });
      }

      const pendingChunks: AgentEvent[] = [];
      const onUsage = (usage: TokenUsage): void => {
        usageReports.push(usage);
      };
      let plan: Action | Action[];
      if (this.#planner.planStream !== undefined) {
        plan = await this.#consumePlanStream(
          this.#planner.planStream(context, onUsage),
          state,
          input,
          pendingChunks
        );
      } else {
        const onChunk =
          this.#observer !== undefined || input.observer !== undefined
            ? this.#makeOnChunk(state, input, pendingChunks)
            : undefined;
        plan = await this.#planner.plan(context, onChunk, onUsage);
      }
      await this.#flushReasoningChunks(pendingChunks, input);
      state = await this.#recordTokenUsage(state, input, usageReports);
      // Recorded: a later failure in this step must not count them again.
      usageReports.length = 0;
      // A stop can arrive while the planner is returning. Do not dispatch an
      // action from a run the operator already stopped.
      const abortedAfterPlan = abortReason(input.runtime?.abortSignal);
      if (abortedAfterPlan !== undefined) {
        return this.#stopState(state, input, abortedAfterPlan);
      }
      plan = this.#stampActionIdentity(plan, state);

      // A planner may return an Action[] to request a parallel tool batch. A
      // one-element array is just a single action; anything longer takes the
      // batch path.
      if (Array.isArray(plan)) {
        if (plan.length === 1) {
          plan = plan[0]!;
        } else {
          return this.#executeToolBatch(state, plan, input);
        }
      }
      const action = plan;
      await this.#appendEvent(state, input, "action_selected", actionPayload(action));

      const decision = await this.#policy.validate({
        action,
        state,
        agent: input.agent,
        host: input.host
      });
      await this.#appendEvent(state, input, "policy_decision", policyPayload(action, decision));

      if (decision.decision === "deny") {
        return {
          status: "step_completed",
          state: await this.#observeDenial(state, action, decision.reason, input)
        };
      }

      if (decision.decision === "stop") {
        return this.#stopState(state, input, decision.reason);
      }

      state = await this.#recordAction(state, action);

      return await this.#dispatchAction(state, action, decision, input);
    } catch (error) {
      // The failure is surfaced as a `task_failed` event via #failState; an
      // embeddable SDK must not write to the host's stderr.
      if (usageReports.length > 0) {
        try {
          state = await this.#recordTokenUsage(state, input, usageReports);
        } catch {
          // Recording usage must never replace the failure being reported.
        }
      }
      const aborted = abortReason(input.runtime?.abortSignal);
      if (aborted !== undefined) return this.#stopState(state, input, aborted);
      return this.#failState(state, input, errorMessage(error));
    }
  }

  /**
   * Single dispatch for an allowed action — shared by the planning step and the
   * approval-resume path so the two can never drift. The action is already
   * recorded in state.actions by the caller.
   */
  async #dispatchAction(
    state: AgentState,
    action: Action,
    decision: PolicyDecision,
    input: AgentRunInput
  ): Promise<AgentStepResult> {
    switch (action.type) {
      case "tool_call":
        return this.#executeToolAction(state, action, input.host, input.runtime, decision, input);
      case "final_answer":
        return this.#complete(state, input, action.content);
    }
  }

  async #executeToolAction(
    state: AgentState,
    action: ToolCallAction,
    host: HostContext,
    runtime: RuntimeControl | undefined,
    decision: PolicyDecision,
    input: AgentRunInput
  ): Promise<AgentStepResult> {
    await this.#appendEvent(state, input, "tool_started", {
      actionId: action.id,
      toolName: action.toolName
    });

    // Progress arrives while the tool runs. The chain keeps the log order and
    // lets the step wait for the last chunk before recording the observation.
    let progressChain = Promise.resolve();
    const onProgress = (event: JsonObject): void => {
      progressChain = progressChain
        .then(() => this.#appendEvent(state, input, "tool_progress", {
          actionId: action.id,
          toolName: action.toolName,
          ...event
        }))
        .catch(() => undefined);
    };

    const [observation] = await this.#toolScheduler.execute([
      {
        action,
        state,
        host,
        runtime,
        policyDecision: decision,
        onProgress
      }
    ]);
    await progressChain;
    if (observation === undefined) {
      return this.#failState(state, input, "tool_scheduler_returned_no_observation");
    }

    await this.#appendEvent(
      state,
      input,
      observation.success ? "tool_completed" : "tool_failed",
      observationPayload(action, observation)
    );
    const saved = await this.#recordObservation(state, observation);

    await this.#appendEvent(saved, input, "observation_recorded", {
      actionId: action.id,
      observationId: observation.id,
      success: observation.success,
      observation: structuredClone(observation) as JsonObject
    });

    return {
      status: "step_completed",
      state: saved
    };
  }

  // Parallel tool batch: a single planning round that dispatches several
  // tool_call actions through the ToolScheduler at once. The whole batch is
  // atomic with respect to policy — if any action is denied/stopped/approval-
  // gated, none execute.
  async #executeToolBatch(
    state: AgentState,
    actions: Action[],
    input: AgentRunInput
  ): Promise<AgentStepResult> {
    const aborted = abortReason(input.runtime?.abortSignal);
    if (aborted !== undefined) return this.#stopState(state, input, aborted);
    if (actions.length === 0 || !actions.every((action) => action.type === "tool_call")) {
      return this.#failState(state, input, "invalid_action_batch");
    }
    const toolActions = actions as ToolCallAction[];

    for (const action of toolActions) {
      await this.#appendEvent(state, input, "action_selected", actionPayload(action));
    }

    const decisions: PolicyDecision[] = [];
    for (const [index, action] of toolActions.entries()) {
      // Each member sees the step budget the earlier members are about to
      // spend. Validating all of them against the same unchanged state let a
      // single large batch walk past maxSteps.
      const projected: AgentState = {
        ...state,
        step: state.step + index,
        toolCallCount: state.toolCallCount + index,
        actions: [...state.actions, ...toolActions.slice(0, index)]
      };
      const decision = await this.#policy.validate({
        action,
        state: projected,
        agent: input.agent,
        host: input.host
      });
      await this.#appendEvent(state, input, "policy_decision", policyPayload(action, decision));
      decisions.push(decision);
    }

    const denied = decisions.find((decision) => decision.decision === "deny");
    if (denied !== undefined) {
      // One denied member fails the whole batch as a single recoverable round:
      // every action is recorded (the log is honest) and each gets a failed
      // policy_denied observation; nothing executes.
      let observed = state;
      for (const action of toolActions) {
        observed = await this.#observeDenial(observed, action, denied.reason, input);
      }
      return { status: "step_completed", state: observed };
    }
    const stopped = decisions.find((decision) => decision.decision === "stop");
    if (stopped !== undefined) {
      return this.#stopState(state, input, stopped.reason);
    }
    let recorded = await this.#recordActions(state, toolActions);

    for (const action of toolActions) {
      await this.#appendEvent(recorded, input, "tool_started", {
        actionId: action.id,
        toolName: action.toolName
      });
    }

    const observations = await this.#toolScheduler.execute(
      toolActions.map((action, index) => ({
        action,
        state: recorded,
        host: input.host,
        runtime: input.runtime,
        policyDecision: decisions[index]
      }))
    );

    for (const [index, action] of toolActions.entries()) {
      const observation = observations[index]!;
      await this.#appendEvent(
        recorded,
        input,
        observation.success ? "tool_completed" : "tool_failed",
        observationPayload(action, observation)
      );
    }

    recorded = await this.#recordObservations(recorded, observations);

    for (const [index, action] of toolActions.entries()) {
      const observation = observations[index]!;
      await this.#appendEvent(recorded, input, "observation_recorded", {
        actionId: action.id,
        observationId: observation.id,
        success: observation.success,
        observation: structuredClone(observation) as JsonObject
      });
    }

    return {
      status: "step_completed",
      state: recorded
    };
  }

  /**
   * Action identity belongs to the kernel, not the model. Adapters may leave
   * `id`/`createdAt` empty (or a weak model may repeat an old id); every planned
   * action is normalized here — before `action_selected` — so the event log,
   * live state, and replay all agree on kernel-stamped identity. The per-round
   * Set build is pointer-hashing only (microseconds against LLM latency).
   */
  #stampActionIdentity(plan: Action | Action[], state: AgentState): Action | Action[] {
    const seen = new Set(state.actions.map((action) => action.id));
    const stamp = (action: Action): Action => {
      const needsId = typeof action.id !== "string" || action.id === "" || seen.has(action.id);
      const needsTime =
        typeof action.createdAt !== "string" ||
        action.createdAt === "" ||
        Number.isNaN(Date.parse(action.createdAt));
      let stamped = action;
      if (needsId || needsTime) {
        stamped = {
          ...action,
          ...(needsId ? { id: this.#idGenerator.nextId() } : {}),
          ...(needsTime ? { createdAt: this.#clock.now() } : {})
        };
      }
      seen.add(stamped.id);
      return stamped;
    };
    return Array.isArray(plan) ? plan.map(stamp) : stamp(plan);
  }

  async #recordAction(state: AgentState, action: Action): Promise<AgentState> {
    return this.#stateStore.save({
      ...state,
      actions: [...state.actions, structuredClone(action)]
    });
  }

  async #recordActions(state: AgentState, actions: Action[]): Promise<AgentState> {
    return this.#stateStore.save({
      ...state,
      actions: [...state.actions, ...actions.map((action) => structuredClone(action))]
    });
  }

  // RecordBudget counters are derived from durable state rather than stored, so
  // `variables` is never polluted.
  async #recordObservation(
    state: AgentState,
    observation: Observation,
    options: { countToolCall?: boolean } = { countToolCall: true }
  ): Promise<AgentState> {
    return this.#stateStore.save({
      ...state,
      status: "running",
      observations: [...state.observations, structuredClone(observation)],
      failureCount: state.failureCount + (observation.success ? 0 : 1),
      step: state.step + 1,
      toolCallCount: state.toolCallCount + (options.countToolCall === false ? 0 : 1)
    });
  }

  // Record planner-reported token usage: emit a `token_usage` event per report and
  // aggregate cumulative `state.tokenUsage`. Replay re-aggregates from the same
  // events, so the reconstructed state matches live state. No-op when nothing was
  // reported (planner couldn't measure usage), so the diff is invisible otherwise.
  /**
   * A policy denial recorded as durable evidence instead of a death sentence:
   * the planned action stays in history, a synthetic FAILED observation carries
   * the reason (the planner sees it next round and adapts), the tool never ran
   * so toolCallCount is untouched, and failureCount rises so maxFailures still
   * bounds a planner that refuses to adapt.
   */
  async #observeDenial(
    state: AgentState,
    action: Action,
    reason: string,
    input: AgentRunInput
  ): Promise<AgentState> {
    const now = this.#clock.now();
    const observation = {
      id: this.#idGenerator.nextId(),
      actionId: action.id,
      success: false,
      error: `policy_denied: ${reason}`,
      startedAt: now,
      completedAt: now
    };
    let updated = await this.#recordAction(state, action);
    updated = await this.#recordObservation(updated, observation, { countToolCall: false });
    await this.#appendEvent(updated, input, "observation_recorded", {
      actionId: action.id,
      observationId: observation.id,
      success: false,
      error: observation.error,
      observation: observation as unknown as JsonObject
    });
    return updated;
  }

  async #recordTokenUsage(
    state: AgentState,
    input: AgentRunInput,
    reports: readonly TokenUsage[]
  ): Promise<AgentState> {
    if (reports.length === 0) {
      return state;
    }
    let inputTokens = state.tokenUsage?.inputTokens ?? 0;
    let outputTokens = state.tokenUsage?.outputTokens ?? 0;
    let totalTokens = state.tokenUsage?.totalTokens ?? 0;
    let model = state.tokenUsage?.model;
    // Optional buckets: once any call reports one, the run total carries it.
    const optional: Record<Bucket, number | undefined> = {
      cacheReadTokens: state.tokenUsage?.cacheReadTokens,
      cacheWriteTokens: state.tokenUsage?.cacheWriteTokens,
      uncachedInputTokens: state.tokenUsage?.uncachedInputTokens,
      reasoningTokens: state.tokenUsage?.reasoningTokens
    };
    const buckets = Object.keys(optional) as Bucket[];
    for (const usage of reports) {
      inputTokens += usage.inputTokens;
      outputTokens += usage.outputTokens;
      totalTokens += usage.totalTokens;
      for (const key of buckets) {
        const value = usage[key];
        if (value === undefined) continue;
        optional[key] = (optional[key] ?? 0) + value;
      }
      if (usage.model !== undefined) {
        model = usage.model;
      }
      await this.#appendEvent(state, input, "token_usage", {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        totalTokens: usage.totalTokens,
        ...(usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadTokens }),
        ...(usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: usage.cacheWriteTokens }),
        ...(usage.uncachedInputTokens === undefined ? {} : { uncachedInputTokens: usage.uncachedInputTokens }),
        ...(usage.reasoningTokens === undefined ? {} : { reasoningTokens: usage.reasoningTokens }),
        ...(usage.model === undefined ? {} : { model: usage.model }),
        ...(usage.metadata === undefined ? {} : { metadata: usage.metadata }),
        step: state.step
      });
    }
    // A bucket nobody reported stays absent: zero would read as "no cache
    // traffic" rather than "not reported".
    const tokenUsage: TokenUsage = {
      inputTokens,
      outputTokens,
      totalTokens,
      ...(optional.cacheReadTokens === undefined ? {} : { cacheReadTokens: optional.cacheReadTokens }),
      ...(optional.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: optional.cacheWriteTokens }),
      ...(optional.uncachedInputTokens === undefined ? {} : { uncachedInputTokens: optional.uncachedInputTokens }),
      ...(optional.reasoningTokens === undefined ? {} : { reasoningTokens: optional.reasoningTokens }),
      ...(model === undefined ? {} : { model })
    };
    return this.#stateStore.save({ ...state, tokenUsage });
  }

  // Batch counterpart of #recordObservation: append every observation and bump
  // step/toolCallCount/failureCount by the batch totals in a single save. All
  // batched actions are tool_call, so each observation counts as a tool call.
  async #recordObservations(state: AgentState, observations: Observation[]): Promise<AgentState> {
    const failures = observations.filter((observation) => !observation.success).length;
    return this.#stateStore.save({
      ...state,
      status: "running",
      observations: [
        ...state.observations,
        ...observations.map((observation) => structuredClone(observation))
      ],
      failureCount: state.failureCount + failures,
      step: state.step + observations.length,
      toolCallCount: state.toolCallCount + observations.length
    });
  }

  async #complete(state: AgentState, input: AgentRunInput, output: string): Promise<AgentResult> {
    const completed = await this.#saveStatus(state, "completed");
    await this.#appendEvent(completed, input, "task_completed", { output });

    return {
      status: "completed",
      output,
      state: completed
    };
  }

  /**
   * On resume, a trailing `tool_call` with no matching observation means the
   * run crashed between executing the tool and persisting its result. Record a
   * synthetic FAILED observation so the planner sees an explicit unknown-result
   * (delivery is at-least-once: the tool MAY have run — the planner should
   * verify rather than assume). No-op when the tail is already reconciled.
   */
  async #reconcileToolTail(state: AgentState, input: AgentRunInput): Promise<AgentState> {
    const last = state.actions.at(-1);
    if (last === undefined || last.type !== "tool_call") {
      return state;
    }
    if (state.observations.some((observation) => observation.actionId === last.id)) {
      return state;
    }
    const now = this.#clock.now();
    const observation = {
      id: this.#idGenerator.nextId(),
      actionId: last.id,
      success: false,
      error: "tool_result_unknown_after_resume",
      startedAt: now,
      completedAt: now
    };
    const updated = await this.#recordObservation(state, observation, { countToolCall: false });
    await this.#appendEvent(updated, input, "observation_recorded", {
      actionId: last.id,
      observationId: observation.id,
      success: false,
      error: observation.error,
      observation: observation as unknown as JsonObject
    });
    return updated;
  }

  async #stopState(state: AgentState, input: AgentRunInput, reason: string): Promise<AgentResult> {
    const stopped = await this.#saveStatus(state, "stopped");
    await this.#appendEvent(stopped, input, "task_stopped", { reason });

    return {
      status: "stopped",
      reason,
      state: stopped
    };
  }

  async #failState(state: AgentState, input: AgentRunInput, error: string): Promise<AgentResult> {
    const failed = await this.#saveStatus(state, "failed");
    await this.#appendEvent(failed, input, "task_failed", { error });

    return {
      status: "failed",
      error,
      state: failed
    };
  }

  async #saveStatus(state: AgentState, status: AgentState["status"]): Promise<AgentState> {
    return this.#stateStore.save({
      ...state,
      status
    });
  }

  #resultForState(state: AgentState): AgentStepResult {
    switch (state.status) {
      case "completed": {
        const finalAnswer = [...state.actions]
          .reverse()
          .find((action) => action.type === "final_answer");

        return {
          status: "completed",
          output: finalAnswer?.type === "final_answer" ? finalAnswer.content : "",
          state
        };
      }
      case "stopped":
        return {
          status: "stopped",
          reason: "already_stopped",
          state
        };
      case "failed":
        return {
          status: "failed",
          error: "already_failed",
          state
        };
      case "running":
        return {
          status: "step_completed",
          state
        };
    }
  }

  async #appendEvent(
    state: AgentState,
    input: AgentRunInput,
    type: ExecutionLogEntry["type"],
    payload: JsonObject
  ): Promise<void> {
    const entry = await this.#stateStore.appendLog({
      id: this.#idGenerator.nextId(),
      runId: state.runId,
      type,
      timestamp: this.#clock.now(),
      payload,
      principalId: state.principalId,
      tenantId: state.tenantId,
      workspaceId: state.workspaceId
    });
    await this.#emitLogEntry(entry, input);
  }

  async #emitCreatedStateEvent(state: AgentState, input: AgentRunInput): Promise<void> {
    const runObserver = input.observer;
    const shouldEmit = this.#emitObserverDirectly || runObserver !== undefined;

    if (!shouldEmit) {
      return;
    }

    let started: ExecutionLogEntry | undefined;
    try {
      started = (
        await this.#stateStore.queryLogs(state.runId, { types: ["task_started"], limit: 1 })
      )[0];
    } catch {
      // Fall back to synthetic event
    }

    if (started !== undefined) {
      await this.#emitLogEntry(started, input);
      return;
    }

    await this.#emitObserver(
      {
        id: this.#idGenerator.nextId(),
        runId: state.runId,
        agentId: state.agentId,
        taskId: state.taskId,
        type: "task_started",
        timestamp: state.createdAt,
        payload: {
          agentId: state.agentId,
          taskId: state.taskId
        },
        traceId: input.host.traceId,
        principalId: state.principalId,
        tenantId: state.tenantId,
        workspaceId: state.workspaceId
      },
      input
    );
  }

  async #emitLogEntry(entry: ExecutionLogEntry, input: AgentRunInput): Promise<void> {
    const { schemaVersion: _schemaVersion, sequence: _sequence, ...rest } = entry;
    const event: AgentEvent = {
      ...rest,
      agentId: input.agent.id,
      taskId: input.task.id
    };
    await this.#emitObserver(event, input);
  }

  async #emitObserver(event: AgentEvent, input: AgentRunInput): Promise<void> {
    // Instance-level observer
    if (this.#emitObserverDirectly) {
      try {
        await this.#observer?.emit(event);
      } catch {
        // Best-effort
      }
    }

    // Run-level observer
    try {
      await input.observer?.emit(event);
    } catch {
      // Best-effort
    }
  }

  #makeOnChunk(
    state: AgentState,
    input: AgentRunInput,
    pendingChunks: AgentEvent[]
  ): (chunk: PlannerChunk) => void {
    let flushPromise: Promise<void> | undefined;

    return (chunk: PlannerChunk): void => {
      pendingChunks.push({
        id: this.#idGenerator.nextId(),
        runId: state.runId,
        agentId: state.agentId,
        taskId: state.taskId,
        type: "reasoning_chunk",
        timestamp: this.#clock.now(),
        payload: {
          content: chunk.content,
          index: chunk.index,
          chunkType: chunk.type,
          plannerStep: state.step
        },
        step: state.step,
        principalId: state.principalId,
        tenantId: state.tenantId,
        workspaceId: state.workspaceId
      });

      // Best-effort background flush for real-time delivery when the planner
      // uses the sync onChunk callback instead of the async planStream.
      // Use a microtask to batch multiple consecutive sync calls into one emit/batchEmit.
      if (!flushPromise) {
        flushPromise = Promise.resolve().then(async () => {
          try {
            await this.#flushReasoningChunks(pendingChunks, input);
          } finally {
            flushPromise = undefined;
          }
        });
      }
    };
  }

  async #consumePlanStream(
    stream: AsyncIterable<PlannerChunk | Action | Action[]>,
    state: AgentState,
    input: AgentRunInput,
    pendingChunks: AgentEvent[]
  ): Promise<Action | Action[]> {
    const pushChunk = this.#makeOnChunk(state, input, pendingChunks);
    let lastAction: Action | Action[] | undefined;
    let actionCount = 0;
    let chunkCount = 0;

    for await (const item of stream) {
      if (isPlannerChunk(item)) {
        pushChunk(item);
        chunkCount++;

        // Flush periodically to provide real-time feedback while reducing IPC pressure.
        if (chunkCount >= 10) {
          await this.#flushReasoningChunks(pendingChunks, input);
          chunkCount = 0;
        }
      } else {
        lastAction = item;
        actionCount += 1;
      }
    }

    // Final flush to ensure all remaining chunks are delivered.
    await this.#flushReasoningChunks(pendingChunks, input);

    if (lastAction === undefined) {
      throw new AgentKernelError(
        "PLANNER_STREAM_NO_ACTION",
        "planStream ended without yielding an Action",
        { runId: state.runId }
      );
    }
    if (actionCount > 1) {
      throw new AgentKernelError(
        "PLANNER_STREAM_MULTIPLE_ACTIONS",
        "planStream yielded more than one Action",
        { runId: state.runId, actionCount }
      );
    }
    return lastAction;
  }

  async #flushReasoningChunks(pendingChunks: AgentEvent[], input: AgentRunInput): Promise<void> {
    const chunks = pendingChunks.splice(0);
    if (chunks.length === 0) {
      return;
    }

    // Instance-level observer
    if (this.#emitObserverDirectly && this.#observer !== undefined) {
      if (this.#observer.batchEmit !== undefined) {
        try {
          await this.#observer.batchEmit(chunks);
        } catch {
          // Best-effort
        }
      } else {
        for (const chunk of chunks) {
          try {
            await this.#observer.emit(chunk);
          } catch {
            // Best-effort
          }
        }
      }
    }

    // Run-level observer
    const runObserver = input.observer;
    if (runObserver !== undefined) {
      if (runObserver.batchEmit !== undefined) {
        try {
          await runObserver.batchEmit(chunks);
        } catch {
          // Best-effort
        }
      } else {
        for (const chunk of chunks) {
          try {
            await runObserver.emit(chunk);
          } catch {
            // Best-effort
          }
        }
      }
    }
  }

}

export function createAgentEngine(options: AgentEngineOptions): AgentEngine {
  return new AgentEngine(options);
}

type RunContextMismatch = {
  field: string;
  expected: string | null;
  received: string | null;
};

function assertRunContextMatches(state: AgentState, input: AgentRunInput): void {
  const mismatches: RunContextMismatch[] = [];

  addMismatch(mismatches, "agent.id", state.agentId, input.agent.id);
  addMismatch(mismatches, "task.id", state.taskId, input.task.id);
  addMismatch(mismatches, "host.tenantId", state.tenantId, input.host.tenantId);
  addMismatch(mismatches, "host.workspaceId", state.workspaceId, input.host.workspaceId);
  addMismatch(mismatches, "host.principal.id", state.principalId, input.host.principal.id);

  if (mismatches.length === 0) {
    return;
  }

  throw new AgentKernelError("RUN_CONTEXT_MISMATCH", "Run context mismatch", {
    runId: state.runId,
    mismatches: mismatches.map((mismatch) => ({ ...mismatch }))
  });
}

function addMismatch(
  mismatches: RunContextMismatch[],
  field: string,
  expected: string | undefined,
  received: string | undefined
): void {
  if (expected === received) {
    return;
  }

  mismatches.push({ field, expected: expected ?? null, received: received ?? null });
}

function actionPayload(action: Action): JsonObject {
  const payload: JsonObject = {
    actionId: action.id,
    actionType: action.type
  };

  if (action.type === "tool_call") {
    payload.toolName = action.toolName;
  }

  payload.action = structuredClone(action) as JsonObject;

  return payload;
}

function policyPayload(action: Action, decision: PolicyDecision): JsonObject {
  const payload: JsonObject = {
    actionId: action.id,
    decision: decision.decision,
    reason: decision.reason,
    sources: [...decision.sources]
  };

  if (decision.decision === "deny") {
    payload.violations = [...decision.violations];
  }

  if (decision.metadata !== undefined) {
    payload.metadata = structuredClone(decision.metadata);
  }

  return payload;
}

function observationPayload(action: Action, observation: Observation): JsonObject {
  const payload: JsonObject = {
    actionId: action.id,
    observationId: observation.id,
    success: observation.success
  };

  if (action.type === "tool_call") {
    payload.toolName = action.toolName;
  }

  if (!observation.success && observation.error !== undefined) {
    payload.error = observation.error;
  }

  return payload;
}


function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}



const textEncoder = new TextEncoder();

function textBytes(value: string): number {
  return textEncoder.encode(value).byteLength;
}




function abortReason(signal: AbortSignal | undefined): string | undefined {
  if (signal?.aborted !== true) {
    return undefined;
  }

  const reason = signal.reason;
  return typeof reason === "string" && reason.length > 0 ? `aborted:${reason}` : "aborted";
}

function isPlannerChunk(item: PlannerChunk | Action | Action[]): item is PlannerChunk {
  if (Array.isArray(item)) {
    return false;
  }
  const t = (item as PlannerChunk).type;
  return t === "thinking" || t === "text";
}
