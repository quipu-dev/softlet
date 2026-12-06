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
import { FileStateStore, createScopedStateStore, describeTable, type Instance } from "@softlet/store";
import { fieldsForTable, tablesIn } from "@softlet/schema";
import { createInstanceTools } from "./tools.js";

const AGENT: Agent = {
  id: "softlet",
  name: "Softlet",
  role: "builder",
  goal: "Grow this instance's interface and data with the user, one step at a time.",
  instructions: "Prefer small page changes. Ask instead of guessing.",
  tools: ["read_page", "apply_page_patch", "ensure_columns"],
  maxSteps: 8
};

const SCOPES = ["page.read", "page.write", "data.read", "data.write"];

export const ALLOWED_TOOLS = ["read_page", "apply_page_patch", "ensure_columns"];

export type RunSummary = {
  runId: string;
  status: AgentResult["status"];
  steps: number;
  output?: string;
  error?: string;
  approval?: { id: string; toolName?: string; arguments?: unknown; reason?: string };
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

export type TableSummary = { table: string; columns: { name: string; kind: string }[] };

export class InstanceRunner {
  readonly instance: Instance;
  readonly #engine: ReturnType<typeof createAgentEngine>;
  readonly #observer = new InMemoryObserver();
  #sequence = 0;

  constructor(instance: Instance, planner: Planner) {
    this.instance = instance;
    this.#engine = createAgentEngine({
      planner,
      policy: new BasicPolicy({
        maxSteps: 8,
        maxFailures: 3,
        allowedTools: ALLOWED_TOOLS,
        requireApprovalForTools: ["apply_page_patch"]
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
    const page = this.instance.page();
    return tablesIn(page).map((table) => {
      const existing = describeTable(this.instance.db(), table);
      const columns =
        existing.length > 0
          ? existing.map((column) => ({ name: column.name, kind: column.kind }))
          : fieldsForTable(page, table).map((field) => ({ name: field.name, kind: field.kind }));
      return { table, columns };
    });
  }

  async run(text: string): Promise<RunSummary> {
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
  }

  async resolveApproval(runId: string, decision: "approved" | "rejected"): Promise<RunSummary> {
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

    // resolveApproval dispatches the approved action and may return
    // `step_completed`; resume drives the loop to a terminal state.
    const result =
      resolved.status === "step_completed"
        ? await this.#engine.resume({ agent: meta.agent, task: meta.task, host: meta.host, runId })
        : resolved;
    const events = this.#observer.events.slice(before);

    if (result.status === "waiting_for_approval") {
      this.#writeMeta({ ...meta, approvalId: result.approvalRequest.id });
    } else {
      this.#deleteMeta(runId);
    }

    return summarise(result, events);
  }

  #metaPath(runId: string): string {
    return join(this.instance.stateDir, "meta", `${runId}.json`);
  }

  #writeMeta(meta: RunMeta): void {
    const path = this.#metaPath(meta.runId);
    mkdirSync(join(this.instance.stateDir, "meta"), { recursive: true });
    writeFileSync(path, `${JSON.stringify(meta, null, 2)}\n`);
  }

  #readMeta(runId: string): RunMeta {
    const path = this.#metaPath(runId);
    if (!existsSync(path)) {
      throw new Error(`no pending approval for run ${runId}`);
    }
    return JSON.parse(readFileSync(path, "utf8")) as RunMeta;
  }

  #deleteMeta(runId: string): void {
    rmSync(this.#metaPath(runId), { force: true });
  }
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
      return {
        ...base,
        approval: {
          id: result.approvalRequest.id,
          ...(action.type === "tool_call" ? { toolName: action.toolName, arguments: action.arguments } : {}),
          reason: result.approvalRequest.reason
        }
      };
    }
    case "waiting_for_schedule":
      return { ...base, error: "waiting_for_schedule" };
  }
}
