import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BasicPolicy,
  InMemoryObserver,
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
import { createInstanceTools } from "./tools.js";

const AGENT: Agent = {
  id: "softlet",
  name: "Softlet",
  role: "builder",
  goal: "Grow this instance's interface and data with the user, one step at a time.",
  instructions: "Prefer small page changes. Never delete user data without asking.",
  tools: ["read_page", "apply_page_patch", "ensure_columns", "query_rows", "update_row", "delete_row"],
  maxSteps: 8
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

type RunMeta = {
  runId: string;
  approvalId: string;
  agent: Agent;
  task: Task;
  host: HostContext;
  at: string;
};

export type TableSummary = { table: string; columns: { name: string; kind: string }[]; rows: number };

const LOCK_TTL_MS = 10 * 60 * 1000;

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
        maxSteps: 8,
        maxFailures: 3,
        allowedTools: ALLOWED_TOOLS,
        requireApprovalForTools: ["apply_page_patch", "update_row", "delete_row"],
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

  async run(text: string): Promise<RunSummary> {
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
      const result = await this.#engine.run({ agent: AGENT, task, host });
      const events = this.#observer.events.slice(before);

      this.#recordTurn({ text, runId: result.state.runId, events, result });
      this.instance.touch();

      if (result.status === "waiting_for_approval") {
        this.#writeMeta({
          runId: result.state.runId,
          approvalId: result.approvalRequest.id,
          agent: AGENT,
          task,
          host,
          at: new Date().toISOString()
        });
      }

      return summarise(result, events);
    });
  }

  async resolveApproval(runId: string, decision: "approved" | "rejected"): Promise<RunSummary> {
    return this.#withLock(async () => {
      const meta = this.#readMeta(runId);
      const before = this.#observer.events.length;

      const resolved = await this.#engine.resolveApproval({
        agent: meta.agent,
        task: meta.task,
        host: meta.host,
        runId,
        approvalId: meta.approvalId,
        decision,
        approver: meta.host.principal
      });

      const result =
        resolved.status === "step_completed"
          ? await this.#engine.resume({ agent: meta.agent, task: meta.task, host: meta.host, runId })
          : resolved;
      const events = this.#observer.events.slice(before);

      this.#recordTurn({ runId, events, result });
      this.instance.touch();

      if (result.status === "waiting_for_approval") {
        this.#writeMeta({ ...meta, approvalId: result.approvalRequest.id });
      } else {
        this.#deleteMeta(runId);
      }

      return summarise(result, events);
    });
  }

  /** Rollback to a stored page snapshot; recorded as a new revision. */
  restore(at: string) {
    const page = this.instance.restore(at);
    this.instance.touch();
    this.#session.append("history/restore", { at, title: page.title });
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

  #acquireLock(): void {
    if (existsSync(this.#lockPath)) {
      try {
        const lock = JSON.parse(readFileSync(this.#lockPath, "utf8")) as { pid?: number; at?: number };
        const age = Date.now() - (lock.at ?? 0);
        const alive = typeof lock.pid === "number" && isAlive(lock.pid);
        if (alive && age < LOCK_TTL_MS) throw new RunConflictError();
      } catch (error) {
        if (error instanceof RunConflictError) throw error;
        // Unreadable lock: treat it as stale and take over.
      }
    }

    mkdirSync(this.instance.stateDir, { recursive: true });
    writeFileSync(this.#lockPath, `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`);
  }

  #recordTurn(input: {
    text?: string;
    runId: string;
    events: AgentEvent[];
    result: AgentResult;
  }): void {
    const { text, runId, events, result } = input;
    const session = this.#session;

    if (text !== undefined) session.append("turn/user", { text, runId });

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

    const terminal = ["completed", "stopped", "failed"].includes(result.status);

    if (result.status === "completed") {
      session.append("assistant/message", { runId, text: result.output });
    }
    if (result.status === "failed") {
      session.append("assistant/message", { runId, text: `这一步失败了：${result.error}` });
    }

    if (terminal) {
      const errorText =
        result.status === "failed"
          ? result.error
          : result.status === "stopped"
            ? result.reason
            : undefined;
      session.append("turn/end", {
        runId,
        status: result.status,
        ...(errorText === undefined ? {} : { error: errorText })
      });
    }

    const page = this.page();
    if (page.title !== this.#session.title()) {
      this.#session.append("session/title", { title: page.title });
    }
  }

  #metaPath(runId: string): string {
    return join(this.instance.stateDir, "meta", `${runId}.json`);
  }

  #writeMeta(meta: RunMeta): void {
    mkdirSync(join(this.instance.stateDir, "meta"), { recursive: true });
    writeFileSync(this.#metaPath(meta.runId), `${JSON.stringify(meta, null, 2)}\n`);
  }

  #readMeta(runId: string): RunMeta {
    const path = this.#metaPath(runId);
    if (!existsSync(path)) throw new Error(`no pending approval for run ${runId}`);
    return JSON.parse(readFileSync(path, "utf8")) as RunMeta;
  }

  #deleteMeta(runId: string): void {
    rmSync(this.#metaPath(runId), { force: true });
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
    events: events.map((event) => ({ type: event.type, payload: event.payload }))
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
