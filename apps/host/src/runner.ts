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
import { currentSession, type SessionFile } from "@softlet/session";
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
  /** Called for every kernel event while the run is in flight. */
  onEvent?: (event: AgentEvent) => void;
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

/** How often a streaming turn writes a draft checkpoint to the session. */
const PARTIAL_WRITE_MS = 400;

type RunDraft = {
  runId?: string;
  text: string;
  thinking: string;
  pendingText: string;
  pendingThinking: string;
  lastWrite: number;
  userRecorded: boolean;
};

export class InstanceRunner {
  readonly instance: Instance;
  readonly #engine: ReturnType<typeof createAgentEngine>;
  readonly #observer = new InMemoryObserver();
  readonly #session: SessionFile;
  readonly #lockPath: string;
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
        text: "",
        thinking: "",
        pendingText: "",
        pendingThinking: "",
        lastWrite: 0,
        userRecorded: false
      };
      const runObserver = {
        emit: async (event: AgentEvent): Promise<void> => {
          this.#observeDraft(draft, text, event);
          options.onEvent?.(event);
        }
      };

      const result = await withRunSignal(options.signal, () =>
        this.#engine.run({
          agent: AGENT,
          task,
          host,
          observer: runObserver,
          ...(options.signal === undefined ? {} : { runtime: { abortSignal: options.signal } })
        })
      );
      const events = this.#observer.events.slice(before);

      this.#recordTurn({
        text,
        runId: result.state.runId,
        events,
        result,
        draft,
        aborted: options.signal?.aborted === true
      });
      this.instance.touch();

      return summarise(result, events);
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

  #observeDraft(draft: RunDraft, text: string, event: AgentEvent): void {
    if (typeof event.runId === "string" && event.runId !== "") draft.runId = event.runId;
    const runId = draft.runId;

    switch (event.type) {
      case "task_started":
        if (runId !== undefined && !draft.userRecorded) {
          this.#session.append("turn/user", { text, runId });
          draft.userRecorded = true;
        }
        if (runId !== undefined) {
          this.#session.append("turn/start", { runId }, { eventId: event.id });
        }
        break;

      case "reasoning_chunk": {
        const payload = asRecord(event.payload);
        const content = typeof payload.content === "string" ? payload.content : "";
        if (content === "") break;
        if (payload.chunkType === "thinking") {
          draft.thinking += content;
          draft.pendingThinking += content;
        } else {
          draft.text += content;
          draft.pendingText += content;
        }
        if (Date.now() - draft.lastWrite >= PARTIAL_WRITE_MS) this.#writeDraft(draft);
        break;
      }

      case "tool_started":
        this.#writeDraft(draft);
        break;
    }
  }

  /**
   * Appends the text produced since the last checkpoint. Deltas keep one long
   * turn near its own size instead of writing the growing prefix over and over;
   * readers concatenate the records of one runId.
   */
  #writeDraft(draft: RunDraft): void {
    if (draft.runId === undefined) return;
    if (draft.pendingText === "" && draft.pendingThinking === "") return;
    this.#session.append("assistant/partial", {
      runId: draft.runId,
      text: draft.pendingText,
      thinking: draft.pendingThinking
    });
    draft.pendingText = "";
    draft.pendingThinking = "";
    draft.lastWrite = Date.now();
  }

  #recordTurn(input: {
    text?: string;
    runId: string;
    events: AgentEvent[];
    result: AgentResult;
    draft: RunDraft;
    aborted: boolean;
  }): void {
    const { text, runId, events, result, draft, aborted } = input;
    const session = this.#session;

    if (text !== undefined && !draft.userRecorded) session.append("turn/user", { text, runId });
    // A completed turn already has the full output; only unfinished turns need
    // the last checkpoint kept.
    if (result.status !== "completed") this.#writeDraft(draft);

    for (const event of events) {
      const payload = asRecord(event.payload);

      switch (event.type) {
        case "task_started":
          session.append("turn/start", { runId }, { eventId: event.id });
          break;

        case "action_selected": {
          if (payload.actionType !== "tool_call") break;
          const action = asRecord(payload.action);
          session.append(
            "tool/call",
            {
              runId,
              toolName: payload.toolName,
              arguments: action.arguments ?? {},
              risk: TOOL_RISK[String(payload.toolName)] ?? "write"
            },
            { eventId: event.id }
          );
          break;
        }

        case "tool_completed":
        case "tool_failed":
          session.append(
            "tool/result",
            {
              runId,
              actionId: payload.actionId,
              toolName: payload.toolName,
              success: payload.success === true,
              ...(typeof payload.error === "string" ? { error: payload.error } : {})
            },
            { eventId: event.id }
          );
          break;

        case "approval_requested": {
          const request = asRecord(payload.approvalRequest);
          const action = asRecord(request.action);
          session.append(
            "approval/requested",
            {
              runId,
              approvalId: payload.approvalId,
              toolName: action.toolName,
              arguments: action.arguments ?? {},
              risk: TOOL_RISK[String(action.toolName)] ?? "write",
              reason: payload.reason
            },
            { eventId: event.id }
          );
          break;
        }

        case "approval_resolved":
          session.append(
            "approval/resolved",
            {
              runId,
              approvalId: payload.approvalId,
              decision: payload.decision,
              ...(typeof payload.reason === "string" ? { reason: payload.reason } : {})
            },
            { eventId: event.id }
          );
          break;

        case "token_usage":
          session.append(
            "turn/usage",
            { runId, input: payload.inputTokens, output: payload.outputTokens },
            { eventId: event.id }
          );
          break;
      }
    }

    // An aborted planner (failed or parked) is a user stop, not an error: the
    // user asked for it, and a red failure note would misreport what happened.
    const stoppedByUser = aborted && (result.status === "failed" || result.status === "stopped");
    const terminal = ["completed", "stopped", "failed"].includes(result.status);

    if (result.status === "completed") {
      session.append("assistant/message", { runId, text: result.output });
    }
    if (result.status === "failed" && !stoppedByUser) {
      session.append("assistant/message", { runId, text: `这一步失败了：${result.error}` });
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
      session.append("turn/end", {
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
