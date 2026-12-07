import type { SessionRecord } from "./types.js";

/** One reasoning block for a step, collapsed to its first line in the UI. */
export type ThinkingRow = {
  kind: "thinking";
  seq: number;
  step: number;
  text: string;
  summary: string;
  durationMs?: number;
};

/** Model prose from a step that continued into a tool call. */
export type NarrationRow = {
  kind: "narration";
  seq: number;
  step: number;
  text: string;
};

/** One tool call and its settled result, if it has one. */
export type ToolRow = {
  kind: "tool";
  seq: number;
  step: number;
  actionId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  status: "running" | "ok" | "error";
  startedAt?: string;
  completedAt?: string;
  latencyMs?: number;
  result?: unknown;
  resultPreview?: string;
  truncated?: boolean;
  resultBytes?: number;
  error?: string;
  meta?: Record<string, unknown>;
};

export type TranscriptRow = ThinkingRow | NarrationRow | ToolRow;

export type TurnStatus = "running" | "completed" | "stopped" | "failed";

/** One user turn reduced to what the transcript renders. */
export type TurnTranscript = {
  runId: string;
  userText?: string;
  rows: TranscriptRow[];
  /** Final answer, or the still-streaming text of the last open step. */
  answer?: string;
  answerFinal: boolean;
  status: TurnStatus;
  answerStep?: number;
  error?: string;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  stepCount: number;
  toolCount: number;
  usage?: { input?: number; output?: number };
};

export type TranscriptSection =
  | { kind: "turn"; turn: TurnTranscript }
  | { kind: "notice"; record: SessionRecord };

type StepAggregate = {
  step: number;
  thinking: string;
  text: string;
  thinkingSeq?: number;
  textSeq?: number;
  thinkingFirst?: number;
  thinkingLast?: number;
};

type MutableTurn = TurnTranscript & {
  steps: Map<number, StepAggregate>;
  toolById: Map<string, ToolRow>;
};

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function stepOf(record: SessionRecord): number {
  return asNumber(record.data.step) ?? 0;
}

function thinkingSummary(text: string, running: boolean): string {
  const paragraphs = text.split(/\r?\n[\t ]*\r?\n/);
  if (running) {
    for (let index = paragraphs.length - 1; index >= 0; index -= 1) {
      const line = paragraphs[index]?.split("\n").find((entry) => entry.trim() !== "");
      if (line !== undefined) return line.replaceAll("**", "").trim();
    }
  }
  const first = text.split("\n").find((line) => line.trim() !== "");
  return (first ?? "").replaceAll("**", "").trim();
}

/**
 * Fold the flat record stream into turns and rows. The same function runs for
 * live records and for a reloaded session, so both render identically.
 */
export function projectTranscript(
  records: SessionRecord[],
  options: { running?: boolean } = {}
): TranscriptSection[] {
  const sections: TranscriptSection[] = [];
  const turns = new Map<string, MutableTurn>();

  for (const record of [...records].sort((left, right) => left.seq - right.seq)) {
    const runId = asString(record.data.runId);
    if (runId === undefined) {
      sections.push({ kind: "notice", record });
      continue;
    }

    let turn = turns.get(runId);
    if (turn === undefined) {
      const started: MutableTurn = {
        runId,
        rows: [],
        answerFinal: false,
        status: "running",
        stepCount: 0,
        toolCount: 0,
        steps: new Map(),
        toolById: new Map()
      };
      turns.set(runId, started);
      turn = started;
      sections.push({ kind: "turn", turn: started });
    }

    switch (record.type) {
      case "turn/user":
        turn.userText = asString(record.data.text) ?? "";
        turn.startedAt ??= record.time;
        break;

      case "turn/start":
        turn.startedAt ??= record.time;
        break;

      case "assistant/partial": {
        const step = stepOf(record);
        const aggregate = turn.steps.get(step) ?? { step, thinking: "", text: "" };
        const text = asString(record.data.text) ?? "";
        const thinking = asString(record.data.thinking) ?? "";
        if (thinking !== "") {
          if (aggregate.thinking === "") {
            aggregate.thinkingSeq = record.seq;
            aggregate.thinkingFirst = record.time;
          }
          aggregate.thinking += thinking;
          aggregate.thinkingLast = record.time;
        }
        if (text !== "") {
          aggregate.textSeq ??= record.seq;
          aggregate.text += text;
        }
        turn.steps.set(step, aggregate);
        break;
      }

      case "tool/call": {
        const actionId = asString(record.data.actionId) ?? `call-${record.seq}`;
        const row: ToolRow = {
          kind: "tool",
          seq: record.seq,
          step: stepOf(record),
          actionId,
          toolName: asString(record.data.toolName) ?? "unknown",
          arguments: asRecord(record.data.arguments),
          status: "running",
          startedAt: asString(record.data.startedAt)
        };
        turn.rows.push(row);
        turn.toolById.set(actionId, row);
        break;
      }

      case "tool/result": {
        const actionId = asString(record.data.actionId) ?? "";
        let row = turn.toolById.get(actionId);
        if (row === undefined) {
          row = {
            kind: "tool",
            seq: record.seq,
            step: stepOf(record),
            actionId,
            toolName: asString(record.data.toolName) ?? "unknown",
            arguments: {},
            status: "running"
          };
          turn.rows.push(row);
          turn.toolById.set(actionId, row);
        }
        row.status = record.data.success === true ? "ok" : "error";
        row.completedAt = asString(record.data.completedAt);
        row.latencyMs = asNumber(record.data.latencyMs);
        row.error = asString(record.data.error);
        row.result = record.data.result;
        row.resultPreview = asString(record.data.resultPreview);
        row.truncated = record.data.truncated === true;
        row.resultBytes = asNumber(record.data.resultBytes);
        row.meta = record.data.meta === undefined ? undefined : asRecord(record.data.meta);
        break;
      }

      case "assistant/message":
        turn.answer = asString(record.data.text) ?? "";
        turn.answerFinal = true;
        turn.answerStep = stepOf(record);
        break;

      case "turn/usage":
        turn.usage = {
          input: asNumber(record.data.input),
          output: asNumber(record.data.output)
        };
        break;

      case "turn/end": {
        const status = asString(record.data.status);
        turn.status = status === "completed" || status === "failed" || status === "stopped"
          ? status
          : "failed";
        turn.error = asString(record.data.error);
        turn.endedAt = record.time;
        break;
      }
    }
  }

  for (const turn of turns.values()) finalizeTurn(turn, options.running === true);
  return sections;
}

function finalizeTurn(turn: MutableTurn, running: boolean): void {
  if (turn.endedAt !== undefined && turn.startedAt !== undefined) {
    turn.durationMs = Math.max(0, turn.endedAt - turn.startedAt);
  }
  if (turn.status === "running" && !running) turn.status = "stopped";

  const stepNumbers = new Set<number>();
  let lastTextStep: number | undefined;
  let lastText = "";

  for (const aggregate of turn.steps.values()) {
    if (aggregate.thinking !== "" || aggregate.text !== "") stepNumbers.add(aggregate.step);
    if (aggregate.text !== "") {
      if (lastTextStep === undefined || aggregate.step >= lastTextStep) {
        lastTextStep = aggregate.step;
        lastText = aggregate.text;
      }
    }
  }

  const toolSteps = new Set(turn.rows.filter((row) => row.kind === "tool").map((row) => row.step));
  for (const row of turn.rows) stepNumbers.add(row.step);

  const answerStep = turn.answerStep ?? (lastTextStep !== undefined && !toolSteps.has(lastTextStep)
    ? lastTextStep
    : undefined);

  if (!turn.answerFinal && answerStep !== undefined && answerStep === lastTextStep) {
    turn.answer = lastText;
  }

  const rows: TranscriptRow[] = [];
  for (const aggregate of turn.steps.values()) {
    if (aggregate.thinking !== "" && aggregate.thinkingSeq !== undefined) {
      rows.push({
        kind: "thinking",
        seq: aggregate.thinkingSeq,
        step: aggregate.step,
        text: aggregate.thinking,
        summary: thinkingSummary(aggregate.thinking, turn.status === "running"),
        ...(aggregate.thinkingFirst !== undefined && aggregate.thinkingLast !== undefined && aggregate.thinkingLast > aggregate.thinkingFirst
          ? { durationMs: aggregate.thinkingLast - aggregate.thinkingFirst }
          : {})
      });
    }
    if (aggregate.text !== "" && aggregate.textSeq !== undefined) {
      if (aggregate.step === answerStep) continue;
      rows.push({ kind: "narration", seq: aggregate.textSeq, step: aggregate.step, text: aggregate.text });
    }
  }
  rows.push(...turn.rows.filter((row) => row.kind === "tool"));
  rows.sort((left, right) => left.seq - right.seq);

  turn.rows = rows;
  turn.stepCount = stepNumbers.size;
  turn.toolCount = turn.rows.filter((row) => row.kind === "tool").length;
}

export const TOOL_TITLES: Record<string, string> = {
  read_page: "读取页面",
  apply_page_patch: "修改页面",
  ensure_columns: "调整数据表",
  query_rows: "查询数据",
  update_row: "修改数据",
  delete_row: "删除数据"
};

export function toolTitle(toolName: string): string {
  return TOOL_TITLES[toolName] ?? "工具调用";
}

/** One-line call summary derived only from the recorded arguments. */
export function toolSummary(toolName: string, args: Record<string, unknown>): string {
  const table = asString(args.table) ?? "";
  switch (toolName) {
    case "read_page":
      return "当前页面";
    case "apply_page_patch": {
      const title = asString(args.title) ?? "";
      const blocks = Array.isArray(args.blocks) ? args.blocks.length : 0;
      return [title, `${blocks} 个区块`].filter((part) => part !== "").join(" · ");
    }
    case "ensure_columns": {
      const columns = Array.isArray(args.columns) ? args.columns.length : 0;
      return `${table} · ${columns} 列`;
    }
    case "query_rows": {
      const limit = asNumber(args.limit);
      return [table, limit === undefined ? "" : `最多 ${limit} 行`].filter((part) => part !== "").join(" · ");
    }
    case "update_row": {
      const rowId = asNumber(args.rowId);
      const fields = Object.keys(asRecord(args.values)).filter((key) => key !== "id");
      return [`${table} #${rowId ?? "?"}`, fields.join("、")].filter((part) => part !== "").join(" · ");
    }
    case "delete_row":
      return `${table} #${asNumber(args.rowId) ?? "?"}`;
    default:
      return Object.values(args)
        .find((value): value is string => typeof value === "string" && value !== "")
        ?? "";
  }
}

/** Human-readable change summary from the tool-owned meta. */
export function toolChange(meta: Record<string, unknown> | undefined): string | undefined {
  if (meta === undefined) return undefined;
  const kind = asString(meta.kind);
  const table = asString(meta.table) ?? "";
  switch (kind) {
    case "page": {
      const title = asString(meta.title) ?? "";
      const blocks = asNumber(meta.blocks) ?? 0;
      const types = Array.isArray(meta.blockTypes)
        ? meta.blockTypes.filter((type): type is string => typeof type === "string")
        : [];
      return [
        title === "" ? "" : `「${title}」`,
        `${blocks} 个区块`,
        types.length > 0 ? types.join("、") : ""
      ]
        .filter((part) => part !== "")
        .join(" · ")
        .replace("」 · ", "」· ");
    }
    case "columns": {
      const columns = asNumber(meta.columns) ?? 0;
      return `${table} · ${columns} 列`;
    }
    case "rows": {
      const total = asNumber(meta.total) ?? 0;
      const returned = asNumber(meta.returned) ?? 0;
      return `${table} · 返回 ${returned} / 共 ${total} 行`;
    }
    case "row": {
      const fields = Array.isArray(meta.fields)
        ? meta.fields.filter((field): field is string => typeof field === "string")
        : [];
      return `${table} #${asNumber(meta.rowId) ?? "?"}${fields.length > 0 ? ` · ${fields.join("、")}` : ""}`;
    }
    case "delete":
      return `${table} #${asNumber(meta.rowId) ?? "?"}`;
    default:
      return undefined;
  }
}

export function formatDuration(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms)) return undefined;
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${Math.round(seconds - minutes * 60)}s`;
}

/** Serialize a tool body for the expanded row; previews stay clearly truncated. */
export function prettyJson(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}
