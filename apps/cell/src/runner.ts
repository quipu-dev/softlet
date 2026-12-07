/** Kernel-backed cell runner: messages, tools, events and the chat transcript. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BasicPolicy,
  InMemoryStateStore,
  NoopMemory,
  createAgentEngine,
  type Agent,
  type AgentEvent,
  type AgentResult,
  type Planner
} from "@softlet/kernel";
import { createDeepSeekConversationPlanner, withRunSignal, type ConversationRecord } from "@softlet/planner";
import type { SessionFile } from "@softlet/session";
import { CELL_TOOL_NAMES, createCellTools } from "./tools.js";
import { projectConversation } from "./conversation.js";

export type CellProfile = {
  baseURL: string;
  model: string;
  reasoning: "auto" | "on" | "off";
  temperature?: number;
  maxOutputTokens?: number;
};

export type CellRunResult = {
  status: AgentResult["status"];
  output?: string;
  error?: string;
  steps: number;
  /** True when the turn wrote into the app directory. */
  changed: boolean;
  /** Full assistant text produced by the run, when any. */
  text?: string;
};

export type Emit = (event: Record<string, unknown>) => void;

const PROTOCOL = `你是「__NAME__」这个软件细胞的构建者。你的工作目录就是这个 cell 的根目录。

整个文件夹都是可改的源码，没有只读内核。工具（路径都相对 cell 根）：
- read：读文件或列目录（例如 app/index.html，或 . 列根目录）。
- write：整文件写入；新建文件、大改用它。
- edit：局部替换，oldString 必须恰好出现一次；小改优先用它。
- shell：在 cell 根目录里跑命令，默认 30 秒超时。它不是沙箱，不要把 cd .. 当边界。

规则：
1. 用户看到的是 app/；要改用户看得见的东西，就改 app/。
2. packages/ 是运行时源码。可以改，但改完要重新构建才生效（下次启动时由 start.js 做）；改坏了这个 cell 就起不来。
3. dist/ 是生成的，不要手改；data/ 是记忆，改它等于改历史。
4. 对话和工具结果都在上下文里。已经看过的内容不要重复读；只有确实需要、且上下文里没有的文件才 read。
5. 只改用户要求的东西。用户没说“顺便”，就不要顺手加功能。
6. 改动直接生效：写进去就是当前状态，没有候选、没有试运行、没有回滚。写错了就再改，工具报错会出现在下一轮上下文里。
7. app/ 是纯前端源码，没有构建步骤：index.html、app.js、style.css 改完刷新就生效。
8. 用中文，简短说明你做了什么，不要复述工具参数。
9. 失败是反馈：命令失败或文件报错时，读错误、再决定下一步；不要为了“确认”反复读同一个文件。
10. 密钥不在这个文件夹里；不要把任何密钥写进来。`;

/** The cell's own `AGENTS.md`, prepended to the protocol so it is load-bearing. */
function readConvention(cellRoot: string): string {
  try {
    const text = readFileSync(join(cellRoot, "AGENTS.md"), "utf8").trim();
    return text.length > 40_000 ? `${text.slice(0, 40_000)}\n…（已截断）` : text;
  } catch {
    return "";
  }
}

function systemPrompt(cellRoot: string, name: string): string {
  const protocol = PROTOCOL.replaceAll("__NAME__", name);
  const convention = readConvention(cellRoot);
  return convention === "" ? protocol : `${convention}\n\n---\n\n${protocol}`;
}

export class CellRunner {
  readonly #apiKey?: string;
  readonly #name: string;
  readonly #profile: CellProfile;

  constructor(options: { name: string; apiKey?: string; profile: CellProfile }) {
    this.#name = options.name;
    this.#apiKey = options.apiKey;
    this.#profile = options.profile;
  }

  get ready(): boolean {
    return this.#apiKey !== undefined;
  }

  async run(
    text: string,
    options: { session: SessionFile; cellRoot: string; emit: Emit; signal?: AbortSignal }
  ): Promise<CellRunResult> {
    const apiKey = this.#apiKey;
    if (apiKey === undefined) throw new Error("no_api_key");

    const { session, cellRoot, emit, signal } = options;
    const history = projectConversation(session.records(), {
      model: this.#profile.model,
      onDropReasoning: (count) => session.append("reasoning/dropped", { count, model: this.#profile.model })
    });
    session.append("message/user", { text });
    session.append("turn/user", { text });

    const persist = (record: ConversationRecord): void => {
      if (record.kind === "assistant") {
        session.append("message/assistant", {
          text: record.text,
          ...(record.reasoning === undefined ? {} : { reasoning: record.reasoning }),
          ...(record.toolCalls === undefined ? {} : { toolCalls: record.toolCalls }),
          model: this.#profile.model
        });
      } else {
        session.append("message/tool", {
          toolCallId: record.toolCallId,
          name: record.name,
          text: record.text,
          ...(record.isError === true ? { isError: true } : {})
        });
      }
    };

    const planner: Planner = createDeepSeekConversationPlanner({
      apiKey,
      baseURL: this.#profile.baseURL,
      model: this.#profile.model,
      reasoning: this.#profile.reasoning,
      system: systemPrompt(cellRoot, this.#name),
      history,
      ...(this.#profile.temperature === undefined ? {} : { temperature: this.#profile.temperature }),
      ...(this.#profile.maxOutputTokens === undefined ? {} : { maxOutputTokens: this.#profile.maxOutputTokens }),
      onRecord: persist
    });

    let changed = false;
    const tools = createCellTools({ cellRoot, onChange: () => (changed = true) });
    const engine = createAgentEngine({
      planner,
      policy: new BasicPolicy({
        maxSteps: Number.POSITIVE_INFINITY,
        maxFailures: 4,
        allowedTools: [...CELL_TOOL_NAMES]
      }),
      stateStore: new InMemoryStateStore(),
      toolRegistry: tools,
      memory: new NoopMemory(),
      contextLimit: 1_000_000
    });

    const agent: Agent = {
      id: this.#name,
      name: this.#name,
      role: "builder",
      goal: "把用户想要的功能写进这个 cell 的 app/",
      instructions: "只改 app/；需要时再读；改动直接生效。",
      tools: [...CELL_TOOL_NAMES],
      maxSteps: 10_000
    };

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
            session.append("tool/call", { name, arguments: args });
            break;
          }
          case "observation_recorded": {
            const observation = asRecord(payload.observation);
            const actionId = typeof observation.actionId === "string" ? observation.actionId : undefined;
            const name = actionId === undefined ? "tool" : calls.get(actionId) ?? "tool";
            const ok = observation.success === true;
            const preview = previewOf(observation);
            emit({ type: "tool", phase: "result", name, ok, preview });
            session.append("tool/result", { name, ok, preview });
            break;
          }
          case "token_usage": {
            emit({ type: "usage", input: payload.inputTokens, output: payload.outputTokens });
            session.append("usage", {
              input: payload.inputTokens ?? 0,
              output: payload.outputTokens ?? 0,
              total: payload.totalTokens ?? 0
            });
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
    session.append("turn/assistant", { text: answer });
    if (result.status !== "completed") {
      // Failures and aborts are visible in `.softlet/run.log`, not only in the browser.
      console.warn(`[cell] turn stopped: ${error ?? result.status}`);
      session.append("message/notice", { text: `这一轮未完成：${error ?? result.status}` });
    }
    emit({ type: "done", status: result.status, text: answer });
    return {
      status: result.status,
      ...(output === undefined ? {} : { output, text: output }),
      ...(error === undefined ? {} : { error }),
      steps: toolSteps,
      changed
    };
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function previewOf(observation: Record<string, unknown>): string {
  if (typeof observation.error === "string" && observation.error !== "") return observation.error;
  try {
    return JSON.stringify(observation.result ?? null);
  } catch {
    return "";
  }
}
