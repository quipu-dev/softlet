import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AGENT_KERNEL_SCHEMA_VERSION,
  AgentKernelError,
  NoopObserver,
  createDefaultClock,
  createRandomIdGenerator,
  type AgentState,
  type AppendLogInput,
  type Clock,
  type CreateStateInput,
  type ExecutionLogEntry,
  type IdGenerator,
  type LogFilter,
  type Observer,
  type StateStore
} from "@softlet/kernel";

export type FileStateStoreOptions = {
  /** Directory holding `runs/` and `logs/`. One per instance. */
  dir: string;
  clock?: Clock;
  idGenerator?: IdGenerator;
  observer?: Observer;
};

/**
 * Durable StateStore: one JSON snapshot per run plus an append-only JSONL log.
 *
 * The point is restart safety. `engine.resume()` after a crash has to find the
 * same state, the same pending approval and a replayable log, so writes are
 * atomic (temp file + rename) and log appends carry a monotonic sequence.
 *
 * Not a database and not multi-process: one host process owns an instance
 * directory. Concurrent writers on the same run are out of scope until M4.
 */
export class FileStateStore implements StateStore {
  readonly #dir: string;
  readonly #clock: Clock;
  readonly #idGenerator: IdGenerator;
  readonly #observer: Observer;

  constructor(options: FileStateStoreOptions) {
    this.#dir = options.dir;
    this.#clock = options.clock ?? createDefaultClock();
    this.#idGenerator = options.idGenerator ?? createRandomIdGenerator("run");
    this.#observer = options.observer ?? new NoopObserver();
    mkdirSync(join(this.#dir, "runs"), { recursive: true });
    mkdirSync(join(this.#dir, "logs"), { recursive: true });
  }

  #statePath(runId: string): string {
    return join(this.#dir, "runs", `${runId}.json`);
  }

  #logPath(runId: string): string {
    return join(this.#dir, "logs", `${runId}.jsonl`);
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

    this.#writeState(state);
    writeFileSync(this.#logPath(runId), "");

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

    return state;
  }

  async load(runId: string): Promise<AgentState> {
    const path = this.#statePath(runId);
    if (!existsSync(path)) {
      throw new AgentKernelError("RUN_NOT_FOUND", `Run not found: ${runId}`, { runId });
    }
    return JSON.parse(readFileSync(path, "utf8")) as AgentState;
  }

  async save(state: AgentState): Promise<AgentState> {
    const current = await this.load(state.runId);

    if (state.schemaVersion !== AGENT_KERNEL_SCHEMA_VERSION) {
      throw new AgentKernelError(
        "STATE_SCHEMA_MISMATCH",
        `State schema version mismatch for run: ${state.runId}`,
        { runId: state.runId, expected: AGENT_KERNEL_SCHEMA_VERSION, received: state.schemaVersion }
      );
    }

    if (state.version !== current.version) {
      throw new AgentKernelError(
        "STATE_VERSION_CONFLICT",
        `State version conflict for run: ${state.runId}`,
        { runId: state.runId, expectedVersion: current.version, receivedVersion: state.version }
      );
    }

    const updated: AgentState = {
      ...state,
      updatedAt: this.#clock.now(),
      version: state.version + 1
    };
    this.#writeState(updated);
    return updated;
  }

  async appendLog(input: AppendLogInput): Promise<ExecutionLogEntry> {
    const entries = await this.listLog(input.runId);

    const entry: ExecutionLogEntry = {
      ...input,
      schemaVersion: AGENT_KERNEL_SCHEMA_VERSION,
      sequence: entries.length + 1
    };

    appendFileSync(this.#logPath(input.runId), `${JSON.stringify(entry)}\n`);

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
      // Observer delivery is best effort; the log on disk is authoritative.
    }

    return structuredClone(entry);
  }

  async listLog(runId: string): Promise<ExecutionLogEntry[]> {
    const path = this.#logPath(runId);
    if (!existsSync(path)) {
      throw new AgentKernelError("RUN_NOT_FOUND", `Run not found: ${runId}`, { runId });
    }

    const raw = readFileSync(path, "utf8");
    return raw
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as ExecutionLogEntry);
  }

  async listLogIds(runId: string): Promise<string[]> {
    return (await this.listLog(runId)).map((entry) => entry.id);
  }

  async queryLogs(runId: string, filter: LogFilter): Promise<ExecutionLogEntry[]> {
    let results = await this.listLog(runId);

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
    return results.slice(offset, limit !== undefined ? offset + limit : undefined);
  }

  #writeState(state: AgentState): void {
    const path = this.#statePath(state.runId);
    const temp = `${path}.tmp`;
    writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
    renameSync(temp, path);
  }
}
