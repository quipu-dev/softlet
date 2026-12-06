import type { Agent, AgentState, ExecutionLogEntry, HostContext, Task } from "./contracts.js";
import { AGENT_KERNEL_SCHEMA_VERSION } from "./contracts.js";
import { AgentKernelError } from "./errors.js";
import type { Clock, IdGenerator } from "./ids.js";
import { createDefaultClock, createRandomIdGenerator } from "./ids.js";
import type { Observer } from "./observer.js";
import { NoopObserver } from "./observer.js";

export type CreateStateInput = {
  agent: Agent;
  task: Task;
  host: HostContext;
};

export type AppendLogInput = Omit<ExecutionLogEntry, "schemaVersion" | "sequence">;

export type LogFilter = {
  types?: ExecutionLogEntry["type"][];
  afterSequence?: number;
  limit?: number;
  offset?: number;
};

export type StateStore = {
  create(input: CreateStateInput): Promise<AgentState>;
  load(runId: string): Promise<AgentState>;
  save(state: AgentState): Promise<AgentState>;
  /**
   * Append a single log entry to the execution log for the given run.
   *
   * Atomicity contract for StateStore implementors:
   * - Each call must assign a unique, monotonically increasing `sequence` number
   *   scoped to the run. No two concurrent calls may produce the same sequence number.
   * - The entry must be durably written (or enqueued atomically) before the
   *   returned Promise resolves. Callers rely on ordering for replay and audit.
   *
   * `reasoning_chunk` entries are observer-only by convention. Implementations
   * may skip persisting them without violating this contract, provided they
   * still deliver them to the Observer before returning.
   */
  appendLog(entry: AppendLogInput): Promise<ExecutionLogEntry>;
  listLog(runId: string): Promise<ExecutionLogEntry[]>;
  queryLogs(runId: string, filter: LogFilter): Promise<ExecutionLogEntry[]>;
  /**
   * Optional cheap projection of the run's log entry ids in sequence order.
   * The runtime prefers this (e.g. for compaction boundaries) over listLog so
   * stores can skip materializing/cloning every payload. Falls back to
   * listLog().map(e => e.id) when absent.
   */
  listLogIds?(runId: string): Promise<string[]>;
};

export type InMemoryStateStoreOptions = {
  idGenerator?: IdGenerator;
  clock?: Clock;
  observer?: Observer;
};

/**
 * Snapshot a state for storage or hand-out. Actions/observations/messages are
 * immutable once appended (the kernel always replaces the arrays and never
 * mutates elements), so snapshots share the elements and copy only the
 * containers plus the mutable leaves (`variables`, `pendingApproval`,
 * `tokenUsage`). This keeps every save/load O(count) pointer work instead of
 * deep-cloning the whole growing transcript each round (O(N²) per run).
 */
function snapshotState(state: AgentState): AgentState {
  const snapshot: AgentState = {
    ...state,
    effectiveScopes: [...state.effectiveScopes],
    messages: [...state.messages],
    actions: [...state.actions],
    observations: [...state.observations],
    variables: structuredClone(state.variables)
  };
  if (state.tokenUsage !== undefined) {
    snapshot.tokenUsage = structuredClone(state.tokenUsage);
  }
  if (state.pendingApproval !== undefined) {
    snapshot.pendingApproval = structuredClone(state.pendingApproval);
  }
  return snapshot;
}

function cloneLogEntry(entry: ExecutionLogEntry): ExecutionLogEntry {
  return structuredClone(entry);
}

export class InMemoryStateStore implements StateStore {
  readonly #states = new Map<string, AgentState>();
  readonly #logs = new Map<string, ExecutionLogEntry[]>();
  readonly #traceIds = new Map<string, string>();
  readonly #idGenerator: IdGenerator;
  readonly #clock: Clock;
  readonly #observer: Observer;

  constructor(options: InMemoryStateStoreOptions = {}) {
    this.#idGenerator = options.idGenerator ?? createRandomIdGenerator("run");
    this.#clock = options.clock ?? createDefaultClock();
    this.#observer = options.observer ?? new NoopObserver();
  }

  async create(input: CreateStateInput): Promise<AgentState> {
    const runId = this.#idGenerator.nextId();
    const now = this.#clock.now();
    const state: AgentState = {
      taskId: input.task.id,
      agentId: input.agent.id,
      runId,
      tenantId: input.host.tenantId,
      workspaceId: input.host.workspaceId,
      principalId: input.host.principal.id,
      effectiveScopes: [...input.host.effectiveScopes],
      status: "running",
      step: 0,
      messages: [],
      actions: [],
      observations: [],
      variables: structuredClone(input.task.initialVariables ?? {}),
      failureCount: 0,
      toolCallCount: 0,
      schemaVersion: AGENT_KERNEL_SCHEMA_VERSION,
      createdAt: now,
      updatedAt: now,
      version: 1
    };

    this.#states.set(runId, snapshotState(state));
    this.#logs.set(runId, []);
    if (input.host.traceId !== undefined) {
      this.#traceIds.set(runId, input.host.traceId);
    }
    await this.appendLog({
      id: this.#idGenerator.nextId(),
      runId,
      type: "task_started",
      timestamp: now,
      payload: {
        agentId: input.agent.id,
        taskId: input.task.id,
        effectiveScopes: [...input.host.effectiveScopes]
      },
      traceId: input.host.traceId,
      principalId: input.host.principal.id,
      tenantId: input.host.tenantId,
      workspaceId: input.host.workspaceId
    });

    return snapshotState(state);
  }

  async load(runId: string): Promise<AgentState> {
    const state = this.#states.get(runId);
    if (state === undefined) {
      throw new AgentKernelError("RUN_NOT_FOUND", `Run not found: ${runId}`, { runId });
    }

    return snapshotState(state);
  }

  async save(state: AgentState): Promise<AgentState> {
    const current = this.#states.get(state.runId);
    if (current === undefined) {
      throw new AgentKernelError("RUN_NOT_FOUND", `Run not found: ${state.runId}`, {
        runId: state.runId
      });
    }

    if (state.schemaVersion !== AGENT_KERNEL_SCHEMA_VERSION) {
      throw new AgentKernelError(
        "STATE_SCHEMA_MISMATCH",
        `State schema version mismatch for run: ${state.runId}`,
        {
          runId: state.runId,
          expected: AGENT_KERNEL_SCHEMA_VERSION,
          received: state.schemaVersion
        }
      );
    }

    if (state.version !== current.version) {
      throw new AgentKernelError(
        "STATE_VERSION_CONFLICT",
        `State version conflict for run: ${state.runId}`,
        {
          runId: state.runId,
          expectedVersion: current.version,
          receivedVersion: state.version
        }
      );
    }

    const updated = snapshotState({
      ...state,
      updatedAt: this.#clock.now(),
      version: state.version + 1
    });
    this.#states.set(updated.runId, updated);

    return snapshotState(updated);
  }

  async appendLog(input: AppendLogInput): Promise<ExecutionLogEntry> {
    const log = this.#logs.get(input.runId);
    if (log === undefined) {
      throw new AgentKernelError("RUN_NOT_FOUND", `Run not found: ${input.runId}`, {
        runId: input.runId
      });
    }

    const entry: ExecutionLogEntry = {
      ...input,
      traceId: input.traceId ?? this.#traceIds.get(input.runId),
      schemaVersion: AGENT_KERNEL_SCHEMA_VERSION,
      sequence: log.length + 1
    };
    log.push(cloneLogEntry(entry));
    try {
      await this.#observer.emit({
        id: entry.id,
        runId: entry.runId,
        type: entry.type,
        timestamp: entry.timestamp,
        payload: entry.payload,
        traceId: entry.traceId,
        principalId: entry.principalId,
        tenantId: entry.tenantId,
        workspaceId: entry.workspaceId
      });
    } catch {
      // Observer delivery is best-effort; state and log writes remain authoritative.
    }

    return cloneLogEntry(entry);
  }

  async listLog(runId: string): Promise<ExecutionLogEntry[]> {
    const log = this.#logs.get(runId);
    if (log === undefined) {
      throw new AgentKernelError("RUN_NOT_FOUND", `Run not found: ${runId}`, { runId });
    }

    return log.map(cloneLogEntry);
  }

  async listLogIds(runId: string): Promise<string[]> {
    const log = this.#logs.get(runId);
    if (log === undefined) {
      throw new AgentKernelError("RUN_NOT_FOUND", `Run not found: ${runId}`, { runId });
    }

    return log.map((entry) => entry.id);
  }

  async queryLogs(runId: string, filter: LogFilter): Promise<ExecutionLogEntry[]> {
    const log = this.#logs.get(runId);
    if (log === undefined) {
      throw new AgentKernelError("RUN_NOT_FOUND", `Run not found: ${runId}`, { runId });
    }

    let results: ExecutionLogEntry[] = log;

    if (filter.types !== undefined && filter.types.length > 0) {
      const typeSet = new Set<string>(filter.types);
      results = results.filter((entry) => typeSet.has(entry.type));
    }

    if (filter.afterSequence !== undefined) {
      const after = filter.afterSequence;
      results = results.filter((entry) => entry.sequence > after);
    }

    const offset = filter.offset ?? 0;
    const limit = filter.limit;
    results = results.slice(offset, limit !== undefined ? offset + limit : undefined);

    return results.map(cloneLogEntry);
  }
}
