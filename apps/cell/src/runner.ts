/** Kernel-backed cell runner: tools, event stream and the chat transcript. */
import {
  BasicPolicy,
  InMemoryStateStore,
  NoopMemory,
  createAgentEngine,
  type Agent,
  type AgentContext,
  type AgentEvent,
  type AgentResult,
  type Planner
} from "@softlet/kernel";
import { createDeepSeekPlanner, withRunSignal } from "@softlet/planner";
import type { SessionFile } from "@softlet/session";
import { appOutline, CELL_TOOL_NAMES, createCellTools } from "./tools.js";

export type CellProfile = {
  baseURL: string;
  model: string;
  reasoning: "auto" | "on" | "off";
  temperature?: number;
  maxOutputTokens?: number;
};

export type Turn = { role: "user" | "assistant"; text: string };

export type CellRunResult = {
  status: AgentResult["status"];
  output?: string;
  error?: string;
  steps: number;
  /** True when the turn wrote into the candidate generation. */
  changed: boolean;
};

export type Emit = (event: Record<string, unknown>) => void;

const SYSTEM_PROMPT = `你是「__NAME__」这个本地软件细胞的构建者。

你能看到的只有 app/ 这个目录；你的工作是把用户想要的功能写进 app/ 的源码里。
可用工具：
- read：读文件或列目录（路径相对 app/）。
- write：整文件写入；新建文件、大改用它。
- edit：局部替换，oldString 必须恰好出现一次；小改优先用它。
- shell：在 app/ 里跑命令（列文件、node --check）；不要用它碰 core/、agent.json 或 vendor/。

规则：
1. 先 read 再改；不要凭空猜文件内容。改完用 read 或 shell 确认，不要重复读同一文件。
2. 只改用户要求的东西。用户没说“顺便”，就不要顺手加功能。
3. 一次只做一件事；改动要小，能让浏览器刷新后立刻看到。
4. 不要改 core/、agent.json、vendor/；不要声称自己改了这些地方。
5. 用中文，简短说明你做了什么，不要复述工具参数。
6. app/ 是纯前端源码，没有构建步骤：index.html、app.js、style.css 改完刷新就生效。
7. 你的写入会先进候选世代，整轮结束后统一检查（语法、启动、读旧记忆）。检查失败则整代丢弃、上一代继续服务，所以一次只改必要的东西。`;

export class CellRunner {
  readonly #planner?: Planner;
  readonly #session: SessionFile;
  readonly #name: string;
  readonly #history: Turn[];
  #turnAppRoot: string | undefined;

  constructor(options: { name: string; session: SessionFile; apiKey?: string; profile: CellProfile }) {
    this.#name = options.name;
    this.#session = options.session;
    this.#history = options.session
      .records()
      .filter((record) => record.type === "turn/user" || record.type === "turn/assistant")
      .map((record): Turn => ({
        role: record.type === "turn/user" ? "user" : "assistant",
        text: typeof record.data.text === "string" ? record.data.text : ""
      }))
      .filter((turn) => turn.text !== "");

    this.#planner = options.apiKey === undefined
      ? undefined
      : createDeepSeekPlanner({
          apiKey: options.apiKey,
          baseURL: options.profile.baseURL,
          model: options.profile.model,
          reasoning: options.profile.reasoning,
          ...(options.profile.temperature === undefined ? {} : { temperature: options.profile.temperature }),
          ...(options.profile.maxOutputTokens === undefined ? {} : { maxOutputTokens: options.profile.maxOutputTokens }),
          system: SYSTEM_PROMPT.replaceAll("__NAME__", options.name),
          buildPrompt: (context) => this.#prompt(context)
        });
  }

  get ready(): boolean {
    return this.#planner !== undefined;
  }

  async run(text: string, options: { appRoot: string; emit: Emit; signal?: AbortSignal }): Promise<CellRunResult> {
    const planner = this.#planner;
    if (planner === undefined) throw new Error("no_api_key");

    const { appRoot, emit, signal } = options;
    this.#turnAppRoot = appRoot;
    let changed = false;
    const tools = createCellTools({ appRoot, onChange: () => (changed = true) });
    const engine = createAgentEngine({
      planner,
      policy: new BasicPolicy({
        maxSteps: Number.POSITIVE_INFINITY,
        maxFailures: 4,
        allowedTools: [...CELL_TOOL_NAMES]
      }),
      stateStore: new InMemoryStateStore(),
      toolRegistry: tools,
      memory: new NoopMemory()
    });

    const agent: Agent = {
      id: this.#name,
      name: this.#name,
      role: "builder",
      goal: "把用户想要的功能写进这个 cell 的 app/",
      instructions: "只改 app/；先读再改；改动尽量小。",
      tools: [...CELL_TOOL_NAMES],
      maxSteps: 1000
    };

    this.#session.append("turn/user", { text });
    let toolSteps = 0;
    const calls = new Map<string, string>();

    const observer = {
      emit: async (event: AgentEvent): Promise<void> => {
        const payload = asRecord(event.payload);
        switch (event.type) {
          case "reasoning_chunk": {
            const content = typeof payload.content === "string" ? payload.content : "";
            if (content === "") break;
            emit({ type: payload.chunkType === "thinking" ? "thinking" : "text", text: content });
            break;
          }
          case "action_selected": {
            if (payload.actionType !== "tool_call") break;
            const action = asRecord(payload.action);
            const actionId = typeof action.id === "string" ? action.id : undefined;
            const name = typeof action.toolName === "string" ? action.toolName : "tool";
            const args = asRecord(action.arguments);
            if (actionId !== undefined) calls.set(actionId, name);
            toolSteps += 1;
            emit({ type: "tool", phase: "call", name, arguments: args });
            this.#session.append("tool/call", { name, arguments: args });
            break;
          }
          case "observation_recorded": {
            const observation = asRecord(payload.observation);
            const actionId = typeof observation.actionId === "string" ? observation.actionId : undefined;
            const name = actionId === undefined ? "tool" : calls.get(actionId) ?? "tool";
            const ok = observation.success === true;
            const preview = previewOf(observation);
            emit({ type: "tool", phase: "result", name, ok, preview });
            this.#session.append("tool/result", { name, ok, preview });
            break;
          }
          case "token_usage": {
            emit({ type: "usage", input: payload.inputTokens, output: payload.outputTokens });
            break;
          }
          default:
            break;
        }
      }
    };

    const result = await withRunSignal(signal, () =>
      engine.run({
        agent,
        task: { id: `task-${Date.now()}`, input: text },
        host: {
          tenantId: this.#name,
          workspaceId: "main",
          principal: { id: "user", type: "user", tenantId: this.#name },
          effectiveScopes: ["app.read", "app.write", "shell"],
          traceId: `trace-${Date.now()}`
        },
        observer,
        ...(signal === undefined ? {} : { runtime: { abortSignal: signal } })
      })
    );

    const output = result.status === "completed" ? result.output : undefined;
    const error = result.status === "completed"
      ? undefined
      : result.status === "failed"
        ? result.error
        : result.status === "stopped"
          ? result.reason
          : `status=${result.status}`;
    const answer = output ?? (error === undefined ? "" : `（这一轮失败：${error}）`);
    this.#session.append("turn/assistant", { text: answer });
    this.#history.push({ role: "user", text }, { role: "assistant", text: answer });
    emit({ type: "done", status: result.status, text: answer });
    return {
      status: result.status,
      ...(output === undefined ? {} : { output }),
      ...(error === undefined ? {} : { error }),
      steps: toolSteps,
      changed
    };
  }

  #prompt(context: AgentContext): string {
    const recent = this.#history.slice(-16);
    const lines = ["以下是之前的对话（最近 16 条）：", ""];
    if (recent.length === 0) lines.push("（这是第一句。）");
    else for (const turn of recent) lines.push(`${turn.role === "user" ? "用户" : "你"}：${turn.text}`);

    const actions = context.recentActions.slice(-4).map((action) => JSON.stringify(action).slice(0, 800));
    const observations = context.recentObservations
      .slice(-4)
      .map((observation) => JSON.stringify({ success: observation.success, error: observation.error, result: observation.result }).slice(0, 1600));

    lines.push(
      "",
      `用户最新这句话：${context.task.input}`,
      "",
      "app/ 当前结构：",
      appOutline(this.#turnAppRoot ?? ""),
      "",
      "本回合最近的动作：",
      actions.length === 0 ? "（无）" : actions.join("\n"),
      "",
      "本回合最近的工具结果：",
      observations.length === 0 ? "（无）" : observations.join("\n"),
      "",
      "继续完成任务。如果已经做完，直接给用户一句简短说明，不要再调用工具。"
    );
    return lines.join("\n");
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function previewOf(observation: Record<string, unknown>): string {
  if (typeof observation.error === "string" && observation.error !== "") return observation.error.slice(0, 1200);
  try {
    const text = JSON.stringify(observation.result ?? null);
    return text.length > 1600 ? `${text.slice(0, 1600)}…` : text;
  } catch {
    return "";
  }
}
