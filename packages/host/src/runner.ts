import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BasicPolicy,
  InMemoryObserver,
  KERNEL_DEFAULT_MAX_ITERATIONS,
  NoopMemory,
  createAgentEngine,
  type Agent,
  type AgentEvent,
  type AgentResult,
  type HostContext,
  type Planner,
  type Task
} from "@softlet/kernel";
import { FileStateStore, createScopedStateStore, type Instance } from "@softlet/store";
import { currentSession, type SessionFile, type SessionRecord } from "@softlet/session";
import { withRunSignal } from "@softlet/planner";
import { createInstanceTools } from "./tools.js";

const AGENT: Agent = {
  id: "softlet",
  name: "Softlet",
  role: "builder",
  goal: "Grow this instance's interface and data with the user, one step at a time.",
  instructions: "Prefer small page changes. Never delete user data without asking.",
  tools: ["read_page", "apply_page_patch", "ensure_columns", "query_rows", "update_row", "delete_row"],
  // Context budget only: the host does not cap steps, so this matches the
  // kernel's last-resort iteration ceiling instead of a smaller per-run limit.
  maxSteps: KERNEL_DEFAULT_MAX_ITERATIONS
};

const SCOPES = ["page.read", "page.write", "data.read", "data.write"];

export const ALLOWED_TOOLS = [
  "read_page",
  "apply_page_patch",
  "ensure_columns",
  "query_rows",
  "update_row",
  "delete_row"
];

/** Approval tier per tool; the UI renders destructive actions differently. */
export const TOOL_RISK: Record<string, "read" | "write" | "destructive"> = {
  read_page: "read",
  query_rows: "read",
  apply_page_patch: "write",
  ensure_columns: "write",
  update_row: "write",
  delete_row: "destructive"
};

export class RunConflictError extends Error {
  constructor() {
    super("another run is already active for this instance");
    this.name = "RunConflictError";
  }
}

export type RunStreamOptions = {
  /** Called for every session record as it is appended, in order. */
  onRecord?: (record: SessionRecord) => void;
  /** Stops the model call and the tool loop. */
  signal?: AbortSignal;
};

export type RunSummary = {
  runId: string;
  status: AgentResult["status"];
  steps: number;
  output?: string;
  error?: string;
  approval?: {
    id: string;
    toolName?: string;
    risk?: "read" | "write" | "destructive";
    arguments?: unknown;
    reason?: string;
  };
  events: { type: string; payload?: unknown }[];
};

export type TableSummary = { table: string; columns: { name: string; kind: string }[]; rows: number };

const LOCK_TTL_MS = 10 * 60 * 1000;

/** Checkpoint cadence: also the live frame cadence on the SSE side. */
const PARTIAL_WRITE_MS = 100;

/** Tool results above this size keep only a preview in the session. */
const RESULT_PREVIEW_BYTES = 32 * 1024;

type RunDraft = {
  runId?: string;
  step: number;
  pendingText: string;
  pendingThinking: string;
  lastWrite: number;
  userRecorded: boolean;
  started: boolean;
  calls: Map<string, { toolName: string; arguments: Record<string, unknown> }>;
};

export class InstanceRunner {
  readonly instance: Instance;
  readonly #engine: ReturnType<typeof createAgentEngine>;
  readonly #observer = new InMemoryObserver();
  readonly #session: SessionFile;
  readonly #lockPath: string;
  #onRecord?: (record: SessionRecord) => void;
  #sequence = 0;

  constructor(instance: Instance, planner: Planner) {
    this.instance = instance;
    this.#session = currentSession(instance.dir, instance.id);
    this.#lockPath = join(instance.stateDir, "run.lock");
    this.#engine = createAgentEngine({
      planner,
      policy: new BasicPolicy({
        // No step cap in policy: the user can stop a run, and an invisible
        // eight-step limit made legitimate longer turns fail. The kernel still
        // has its last-resort iteration guard (KERNEL_DEFAULT_MAX_ITERATIONS).
        maxSteps: Number.POSITIVE_INFINITY,
        maxFailures: 3,
        allowedTools: ALLOWED_TOOLS,
        repeatedActionThreshold: 2
      }),
      stateStore: createScopedStateStore(new FileStateStore({ dir: instance.stateDir }), instance.id),
      toolRegistry: createInstanceTools(instance),
      memory: new NoopMemory(),
      observer: this.#observer
    });
  }

  page() {
    return this.instance.page();
  }

  tables(): TableSummary[] {
    return this.instance.tables();
  }

  session(): SessionFile {
    return this.#session;
  }

  /** True when another run owns the instance lock. */
  isLocked(): boolean {
    return this.#hasActiveLock();
  }

  async run(text: string, options: RunStreamOptions = {}): Promise<RunSummary> {
    return this.#withLock(async () => {
      const sequence = ++this.#sequence;
      const task: Task = {
        id: `task-${Date.now()}-${sequence}`,
        input: text,
        initialVariables: { page: this.page(), tables: this.tables() }
      };
      const host: HostContext = {
        tenantId: this.instance.id,
        workspaceId: "main",
        principal: { id: "local-user", type: "user", tenantId: this.instance.id },
        effectiveScopes: [...SCOPES],
        traceId: `trace-${Date.now()}-${sequence}`
      };

      const before = this.#observer.events.length;
      const draft: RunDraft = {
        step: 0,
        pendingText: "",
        pendingThinking: "",
        lastWrite: 0,
        userRecorded: false,
        started: false,
        calls: new Map()
      };

      this.#onRecord = options.onRecord;
      try {
        const result = await withRunSignal(options.signal, () =>
          this.#engine.run({
            agent: AGENT,
            task,
            host,
            observer: {
              emit: async (event: AgentEvent): Promise<void> => {
                this.#recordEvent(draft, text, event);
              }
            },
            ...(options.signal === undefined ? {} : { runtime: { abortSignal: options.signal } })
          })
        );
        const events = this.#observer.events.slice(before);

        this.#finishTurn({ text, result, draft, aborted: options.signal?.aborted === true });
        this.instance.touch();

        return summarise(result, events);
      } finally {
        this.#onRecord = undefined;
      }
    });
  }

  /** Move the page cursor to an existing version and record the jump. */
  checkout(seq: number) {
    const page = this.instance.checkout(seq);
    this.#session.append("history/checkout", { seq, title: page.title });
    return page;
  }

  async #withLock<T>(fn: () => Promise<T>): Promise<T> {
    this.#acquireLock();
    try {
      return await fn();
    } finally {
      rmSync(this.#lockPath, { force: true });
    }
  }

  #hasActiveLock(): boolean {
    if (!existsSync(this.#lockPath)) return false;
    try {
      const lock = JSON.parse(readFileSync(this.#lockPath, "utf8")) as { pid?: number; at?: number };
      const age = Date.now() - (lock.at ?? 0);
      const alive = typeof lock.pid === "number" && isAlive(lock.pid);
      return alive && age < LOCK_TTL_MS;
    } catch {
      // Unreadable lock: treat it as stale.
      return false;
    }
  }

  #acquireLock(): void {
    if (this.#hasActiveLock()) throw new RunConflictError();

    mkdirSync(this.instance.stateDir, { recursive: true });
    writeFileSync(this.#lockPath, `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`);
  }

  /** Append the record for one kernel event as soon as it happens. */
  #recordEvent(draft: RunDraft, text: string, event: AgentEvent): void {
    if (typeof event.runId === "string" && event.runId !== "") draft.runId = event.runId;
    const runId = draft.runId;
    if (runId === undefined) return;
    const payload = asRecord(event.payload);

    switch (event.type) {
      case "task_started":
        if (!draft.userRecorded) {
          this.#record("turn/user", { text, runId });
          draft.userRecorded = true;
        }
        if (!draft.started) {
          this.#record("turn/start", { runId }, { eventId: event.id });
          draft.started = true;
        }
        break;

      case "context_built":
        draft.step = numberField(payload, "step") ?? draft.step;
        break;

      case "reasoning_chunk": {
        const content = typeof payload.content === "string" ? payload.content : "";
        if (content === "") break;
        draft.step = numberField(payload, "plannerStep") ?? draft.step;
        if (payload.chunkType === "thinking") draft.pendingThinking += content;
        else draft.pendingText += content;
        if (Date.now() - draft.lastWrite >= PARTIAL_WRITE_MS) this.#flushDraft(draft);
        break;
      }

      case "action_selected": {
        if (payload.actionType !== "tool_call") break;
        this.#flushDraft(draft);
        const action = asRecord(payload.action);
        const actionId = typeof action.id === "string"
          ? action.id
          : typeof payload.actionId === "string" ? payload.actionId : undefined;
        if (actionId === undefined) break;
        const toolName = typeof payload.toolName === "string"
          ? payload.toolName
          : String(action.toolName ?? "unknown");
        const args = asRecord(action.arguments);
        draft.calls.set(actionId, { toolName, arguments: args });
        this.#record(
          "tool/call",
          {
            runId,
            step: draft.step,
            actionId,
            toolName,
            arguments: args,
            risk: TOOL_RISK[toolName] ?? "write",
            startedAt: event.timestamp
          },
          { eventId: event.id }
        );
        break;
      }

      case "observation_recorded": {
        const observation = asRecord(payload.observation);
        const actionId = typeof payload.actionId === "string"
          ? payload.actionId
          : typeof observation.actionId === "string" ? observation.actionId : undefined;
        if (actionId === undefined) break;
        const call = draft.calls.get(actionId);
        this.#record(
          "tool/result",
          {
            runId,
            step: draft.step,
            actionId,
            ...(call === undefined ? {} : { toolName: call.toolName }),
            success: observation.success === true,
            ...(typeof observation.error === "string" ? { error: observation.error } : {}),
            ...(typeof observation.startedAt === "string" ? { startedAt: observation.startedAt } : {}),
            ...(typeof observation.completedAt === "string" ? { completedAt: observation.completedAt } : {}),
            ...(typeof observation.latencyMs === "number" ? { latencyMs: observation.latencyMs } : {}),
            ...resultFields(observation.result),
            ...(call === undefined ? {} : { meta: toolMeta(call.toolName, call.arguments, observation.result) })
          },
          { eventId: event.id }
        );
        break;
      }

      case "token_usage":
        this.#record(
          "turn/usage",
          {
            runId,
            ...(typeof payload.inputTokens === "number" ? { input: payload.inputTokens } : {}),
            ...(typeof payload.outputTokens === "number" ? { output: payload.outputTokens } : {})
          },
          { eventId: event.id }
        );
        break;
    }
  }

  /** Append one record and forward it to the live listener. */
  #record(type: string, data: Record<string, unknown>, options: { eventId?: string; time?: number } = {}): void {
    const record = this.#session.append(type, data, options);
    if (record !== undefined) this.#onRecord?.(record);
  }

  /**
   * Append the text produced since the last checkpoint. Deltas keep one long
   * turn near its own size instead of writing the growing prefix over and over;
   * readers concatenate the records of one runId and step.
   */
  #flushDraft(draft: RunDraft): void {
    if (draft.runId === undefined) return;
    if (draft.pendingText === "" && draft.pendingThinking === "") return;
    this.#record("assistant/partial", {
      runId: draft.runId,
      step: draft.step,
      text: draft.pendingText,
      thinking: draft.pendingThinking
    });
    draft.pendingText = "";
    draft.pendingThinking = "";
    draft.lastWrite = Date.now();
  }

  #finishTurn(input: {
    text: string;
    result: AgentResult;
    draft: RunDraft;
    aborted: boolean;
  }): void {
    const { text, result, draft, aborted } = input;
    const runId = result.state.runId;

    if (!draft.userRecorded) {
      this.#record("turn/user", { text, runId });
      draft.userRecorded = true;
    }
    if (!draft.started) {
      this.#record("turn/start", { runId });
      draft.started = true;
    }
    // Keep the tail (thinking, and the final-step text the message supersedes).
    this.#flushDraft(draft);

    // An aborted planner (failed or parked) is a user stop, not an error: the
    // user asked for it, and a red failure note would misreport what happened.
    const stoppedByUser = aborted && (result.status === "failed" || result.status === "stopped");
    const terminal = ["completed", "stopped", "failed"].includes(result.status);

    if (result.status === "completed") {
      this.#record("assistant/message", { runId, step: draft.step, text: result.output });
    }
    if (result.status === "failed" && !stoppedByUser) {
      this.#record("assistant/message", { runId, step: draft.step, text: `这一步失败了：${result.error}` });
    }

    if (terminal) {
      const errorText =
        result.status === "failed"
          ? stoppedByUser
            ? undefined
            : result.error
          : result.status === "stopped"
            ? stoppedByUser
              ? undefined
              : result.reason
            : undefined;
      this.#record("turn/end", {
        runId,
        status: stoppedByUser ? "stopped" : result.status,
        ...(errorText === undefined ? {} : { error: errorText })
      });
    }

    const page = this.page();
    if (page.title !== this.#session.title()) {
      this.#session.append("session/title", { title: page.title });
    }
  }

}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Store small results whole, large ones as a marked preview. */
function resultFields(result: unknown): Record<string, unknown> {
  if (result === undefined) return {};
  let serialized: string;
  try {
    serialized = JSON.stringify(result) ?? "null";
  } catch {
    return { truncated: true };
  }
  const bytes = Buffer.byteLength(serialized);
  if (bytes <= RESULT_PREVIEW_BYTES) return { result };
  return {
    resultPreview: serialized.slice(0, RESULT_PREVIEW_BYTES),
    truncated: true,
    resultBytes: bytes
  };
}

/** Tool-owned presentation facts; never re-derived from the result shape by the UI. */
function toolMeta(
  toolName: string,
  args: Record<string, unknown>,
  result: unknown
): Record<string, unknown> | undefined {
  const value = asRecord(result);
  const table = typeof value.table === "string" ? value.table : String(args.table ?? "");
  const rowId = typeof args.rowId === "number" ? args.rowId : Number(args.rowId);

  switch (toolName) {
    case "read_page":
      return {
        kind: "page",
        title: typeof value.title === "string" ? value.title : "",
        blocks: Array.isArray(value.blocks) ? value.blocks.length : 0
      };

    case "apply_page_patch": {
      const page = asRecord(value.page);
      const blocks = Array.isArray(page.blocks) ? page.blocks : [];
      return {
        kind: "page",
        title: typeof page.title === "string" ? page.title : "",
        blocks: blocks.length,
        blockTypes: blocks
          .map((block) => asRecord(block).type)
          .filter((type): type is string => typeof type === "string")
      };
    }

    case "ensure_columns":
      return {
        kind: "columns",
        table,
        columns: Array.isArray(value.columns) ? value.columns.length : 0
      };

    case "query_rows":
      return {
        kind: "rows",
        table,
        total: typeof value.total === "number" ? value.total : 0,
        returned: Array.isArray(value.items) ? value.items.length : 0
      };

    case "update_row":
      return {
        kind: "row",
        table,
        rowId: Number.isFinite(rowId) ? rowId : 0,
        fields: Object.keys(asRecord(args.values)).filter((key) => key !== "id")
      };

    case "delete_row":
      return { kind: "delete", table, rowId: Number.isFinite(rowId) ? rowId : 0 };

    default:
      return undefined;
  }
}

function summarise(result: AgentResult, events: AgentEvent[]): RunSummary {
  const base = {
    runId: result.state.runId,
    status: result.status,
    steps: events.filter((event) => event.type === "action_selected").length,
    // Token-level reasoning chunks are for live streaming; keeping them in a
    // JSON summary turns one turn into a megabyte of payload.
    events: events
      .filter((event) => event.type !== "reasoning_chunk")
      .map((event) => ({ type: event.type, payload: event.payload }))
  };

  switch (result.status) {
    case "completed":
    case "waiting_for_user":
      return { ...base, output: result.output };
    case "failed":
      return { ...base, error: result.error };
    case "stopped":
      return { ...base, error: result.reason };
    case "waiting_for_approval": {
      const action = result.approvalRequest.action;
      const toolName = action.type === "tool_call" ? action.toolName : undefined;
      return {
        ...base,
        approval: {
          id: result.approvalRequest.id,
          ...(toolName === undefined ? {} : { toolName, risk: TOOL_RISK[toolName] ?? "write" }),
          ...(action.type === "tool_call" ? { arguments: action.arguments } : {}),
          reason: result.approvalRequest.reason
        }
      };
    }
    case "waiting_for_schedule":
      return { ...base, error: "waiting_for_schedule" };
  }
}
