/**
 * Pure projection from the flat record stream to turns, process rows and
 * one-line summaries. The same function runs for a live turn and for a
 * reloaded session, so both render identically.
 */
import type { Item, ToolImage } from "./types.js";

export type ThinkingRow = { kind: "thinking"; text: string; summary: string; time?: number };
export type NarrationRow = { kind: "narration"; text: string; time?: number };
export type NoticeRow = { kind: "notice"; text: string; time?: number };
export type ToolRow = {
  kind: "tool";
  name: string;
  summary: string;
  arguments: unknown;
  /** Which call this row is, so results find their own call in a parallel batch. */
  toolCallId?: string;
  ok?: boolean;
  preview?: string;
  /** Output that arrived while the tool was still running. */
  output?: string;
  /** A picture the row renders from the attachment store. */
  image?: ToolImage;
  /** Where the picture came from, for the caption only. */
  sourcePath?: string;
  time?: number;
};

export type ProcessRow = ThinkingRow | NarrationRow | NoticeRow | ToolRow;

/** One finished piece of an answer; `time` is when the text stopped changing. */
export type AnswerBlock = {
  text: string;
  time?: number;
  /** The interrupted half of an answer: no finished message took it over. */
  draft?: boolean;
  /** Written by the resume that continued the block above it. */
  resumed?: boolean;
};

export type Turn = {
  index: number;
  running: boolean;
  status: "running" | "done" | "stopped";
  user?: string;
  /** Pictures the reader attached to this prompt. */
  userImages?: ToolImage[];
  rows: ProcessRow[];
  answer: AnswerBlock[];
  startedAt?: number;
  endedAt?: number;
  steps: number;
  tools: string[];
};

/** How much live output a row keeps; more lives in the spill file. */
const LIVE_OUTPUT_CHARS = 4_000;

/**
 * What a call that never reported back says. Mirrors the wording the host
 * writes for a turn that was cut off (`packages/cell-host/src/turn.ts`).
 */
const INTERRUPTED_RESULT = "（这次工具调用没有结果：回合在执行中被中断。它可能已经生效，也可能没有。）";

const TOOL_TITLES: Record<string, string> = {
  read: "读取",
  write: "写入",
  edit: "编辑",
  shell: "命令"
};

/** Model reasoning may carry a `<signature>` block; it never reaches the UI. */
export function reasoningText(text: string): string {
  const opening = "<signature>";
  const closing = "</signature>";
  if (!text.startsWith(opening)) return text;
  const end = text.indexOf(closing, opening.length);
  if (end === -1) return "";
  let start = end + closing.length;
  while (start < text.length && (text[start] === "\n" || text[start] === "\r")) start += 1;
  return text.slice(start);
}

export function firstLine(text: string): string {
  const newline = text.indexOf("\n");
  return newline === -1 ? text : text.slice(0, newline);
}

/** The first line that actually has words, skipping leading blank lines. */
function firstContentLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() !== "") return line;
  }
  return "";
}

/** The leading line of the most recent finished paragraph, so a streaming summary advances. */
export function latestCompletedParagraphFirstLine(text: string): string {
  let summary = "";
  let paragraphStart = 0;
  const separator = /\r?\n(?:[\t ]*\r?\n)+/g;
  for (;;) {
    const next = separator.exec(text);
    const paragraphEnd = next === null ? text.length : next.index + next[0].indexOf("\n");
    const newline = text.indexOf("\n", paragraphStart);
    if (newline !== -1 && newline <= paragraphEnd) {
      const candidate = text.slice(paragraphStart, newline).trim();
      if (candidate !== "") summary = candidate;
    }
    if (next === null) return summary;
    paragraphStart = next.index + next[0].length;
  }
}

export function thinkingSummary(text: string, running: boolean): string {
  // Prefer the last finished paragraph while streaming so the summary does not
  // chase every token. A thought that is still a single line has no finished
  // paragraph yet; fall back to that line rather than leaving the row blank
  // for the whole turn.
  const source = running
    ? latestCompletedParagraphFirstLine(text) || firstContentLine(text)
    : firstContentLine(text);
  return source.replaceAll("**", "").trim();
}

/** A shell result that left a process running: the model got this as its tool result. */
export type BackgroundReceipt = { jobId: string; pid?: number; tail?: string };

/**
 * Tool results are JSON strings. A receipt is recognised by its `background`
 * flag; parsing only happens when that flag is present, so large ordinary
 * results never pay for a JSON.parse on every render.
 */
export function backgroundReceiptOf(preview: string | undefined): BackgroundReceipt | undefined {
  if (preview === undefined || !preview.includes('"background":true')) return undefined;
  try {
    const value = JSON.parse(preview) as { background?: unknown; jobId?: unknown; pid?: unknown; tail?: unknown };
    if (value.background !== true || typeof value.jobId !== "string" || value.jobId === "") return undefined;
    return {
      jobId: value.jobId,
      ...(typeof value.pid === "number" ? { pid: value.pid } : {}),
      ...(typeof value.tail === "string" ? { tail: value.tail } : {})
    };
  } catch {
    return undefined;
  }
}

export function toolTitle(name: string): string {
  return TOOL_TITLES[name] ?? name;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** One line of what a tool call was about; the body has the rest. */
export function toolSummary(name: string, args: unknown): string {
  const record = asRecord(args);
  switch (name) {
    case "read":
      return asString(record.path) ?? ".";
    case "write":
      return asString(record.path) ?? "?";
    case "edit":
      return asString(record.path) ?? "?";
    case "shell": {
      const command = asString(record.command) ?? "";
      return firstLine(command).slice(0, 60);
    }
    default: {
      const first = Object.values(record)[0];
      return typeof first === "string" ? first.slice(0, 60) : "";
    }
  }
}

export function formatDuration(ms: number): string | undefined {
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m${seconds}s`;
}

/**
 * Whole-second clock for a live turn. Unlike `formatDuration` it never shows
 * decimals or rounds up, so the digits count steadily instead of jittering.
 */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) {
    return `${hours}h${String(minutes).padStart(2, "0")}m${String(seconds).padStart(2, "0")}s`;
  }
  if (minutes > 0) return `${minutes}m${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

/**
 * Which row a result or a live chunk belongs to.
 *
 * A parallel batch writes its calls first and its results after, so position
 * alone cannot pair them: the id does. Sessions written before calls carried an
 * id fall back to the oldest open call — results arrive in dispatch order.
 */
function openCallFor(rows: ProcessRow[], open: number[], toolCallId: string | undefined): number | undefined {
  if (toolCallId === undefined) return open[0];
  return open.find((at) => {
    const row = rows[at];
    return row !== undefined && row.kind === "tool" && row.toolCallId === toolCallId;
  });
}

function rowsOf(body: Item[], running: boolean, limit: number): ProcessRow[] {
  const rows: ProcessRow[] = [];
  /** Rows whose call has no result yet, in dispatch order. */
  const open: number[] = [];
  for (const [index, item] of body.entries()) {
    if (index > limit) break;
    if (item.kind === "thinking") {
      const text = reasoningText(item.text);
      if (text.trim() === "") continue;
      rows.push({ kind: "thinking", text, summary: thinkingSummary(text, running), ...(item.time === undefined ? {} : { time: item.time }) });
      continue;
    }
    if (item.kind === "assistant") {
      rows.push({ kind: "narration", text: item.text, ...(item.time === undefined ? {} : { time: item.time }) });
      continue;
    }
    if (item.kind === "notice") {
      rows.push({ kind: "notice", text: item.text, ...(item.time === undefined ? {} : { time: item.time }) });
      continue;
    }
    if (item.kind !== "tool") continue;
    if (item.phase === "call") {
      rows.push({
        kind: "tool",
        name: item.name,
        summary: toolSummary(item.name, item.arguments),
        arguments: item.arguments,
        ...(item.toolCallId === undefined ? {} : { toolCallId: item.toolCallId }),
        ...(item.time === undefined ? {} : { time: item.time })
      });
      open.push(rows.length - 1);
      continue;
    }
    if (item.phase === "output") {
      // Live output belongs to the call that is still open: its own when the
      // record says which, else the one that started most recently. Only the
      // tail is kept: the full stream is in the spill file or the job log.
      const at = openCallFor(rows, open, item.toolCallId) ?? open.at(-1);
      const row = at === undefined ? undefined : rows[at];
      if (row !== undefined && row.kind === "tool") {
        row.output = `${row.output ?? ""}${item.text}`.slice(-LIVE_OUTPUT_CHARS);
      }
      continue;
    }
    const at = openCallFor(rows, open, item.toolCallId);
    const row = at === undefined ? undefined : rows[at];
    if (at !== undefined && row !== undefined && row.kind === "tool") {
      open.splice(open.indexOf(at), 1);
      row.ok = item.ok;
      row.preview = item.preview;
      if (item.image !== undefined) row.image = item.image;
      if (item.sourcePath !== undefined) row.sourcePath = item.sourcePath;
      continue;
    }
    // A result whose call is not in this stretch of the log still has to show.
    rows.push({
      kind: "tool",
      name: item.name,
      summary: "",
      arguments: {},
      ...(item.toolCallId === undefined ? {} : { toolCallId: item.toolCallId }),
      ok: item.ok,
      preview: item.preview,
      ...(item.image === undefined ? {} : { image: item.image }),
      ...(item.sourcePath === undefined ? {} : { sourcePath: item.sourcePath })
    });
  }
  // A closed turn cannot still be running a tool: a row left open was cut off.
  // Saying so beats a spinner that never stops, and it also covers sessions
  // whose process died before it could write the ending itself.
  if (!running) {
    for (const at of open) {
      const row = rows[at];
      if (row === undefined || row.kind !== "tool") continue;
      row.ok = false;
      row.preview ??= INTERRUPTED_RESULT;
    }
  }
  return rows;
}

/** Fold the flat stream into turns: one per user message, trailing answer outside the process. */
type UserItem = Extract<Item, { kind: "user" }>;

export function groupTurns(items: Item[], streaming: boolean): Turn[] {
  const drafts: Array<{ user?: UserItem; body: Item[] }> = [];
  let user: UserItem | undefined;
  let body: Item[] = [];
  for (const item of items) {
    if (item.kind === "user") {
      drafts.push({ user, body });
      user = item;
      body = [];
      continue;
    }
    body.push(item);
  }
  drafts.push({ user, body });

  const leading = drafts[0];
  if (leading !== undefined && leading.user === undefined && leading.body.length === 0) drafts.shift();

  return drafts.map((draft, index) => buildTurn(draft, index, streaming && index === drafts.length - 1));
}

function buildTurn(draft: { user?: UserItem; body: Item[] }, index: number, running: boolean): Turn {
  let lastProcess = -1;
  for (const [position, item] of draft.body.entries()) {
    if (item.kind === "thinking" || item.kind === "tool" || item.kind === "notice") lastProcess = position;
  }

  const rows = rowsOf(draft.body, running, lastProcess);
  const answer = draft.body
    .filter((item, position) => position > lastProcess && item.kind === "assistant")
    .map((item) => {
      const assistant = item as { text: string; time?: number; draft?: boolean; resumed?: boolean };
      return {
        text: assistant.text,
        ...(assistant.time === undefined ? {} : { time: assistant.time }),
        ...(assistant.draft === true ? { draft: true } : {}),
        ...(assistant.resumed === true ? { resumed: true } : {})
      };
    });
  const times = draft.body.map((item) => item.time).filter((time): time is number => typeof time === "number");
  const calls = draft.body.filter((item): item is Extract<Item, { kind: "tool"; phase: "call" }> =>
    item.kind === "tool" && item.phase === "call"
  );
  const stopped = rows.some((row) => row.kind === "notice" && /未完成|中止|已停止/.test(row.text));
  // Start at the prompt, not the first token: the reader asked how long the
  // model has been working, including the wait before anything came back.
  const startedAt = draft.user?.time ?? times[0];
  const endedAt = times[times.length - 1];

  return {
    index,
    running,
    status: running ? "running" : stopped ? "stopped" : "done",
    ...(draft.user === undefined ? {} : { user: draft.user.text }),
    ...(draft.user?.images === undefined || draft.user.images.length === 0 ? {} : { userImages: draft.user.images }),
    rows,
    answer,
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(endedAt === undefined ? {} : { endedAt }),
    steps: calls.length,
    tools: [...new Set(calls.map((call) => call.name))]
  };
}

/** The collapsed header: state, duration, size of the work. */
export function turnLabel(turn: Turn): string {
  const parts = [turn.running ? "正在执行" : turn.status === "stopped" ? "已停止" : "已完成"];
  const duration =
    turn.startedAt === undefined || turn.endedAt === undefined ? undefined : formatDuration(Math.max(0, turn.endedAt - turn.startedAt));
  if (duration !== undefined && !turn.running) parts.push(duration);
  if (turn.steps > 0) parts.push(`${turn.steps} 步`);
  if (turn.tools.length > 0) parts.push(`${turn.tools.map(toolTitle).join("、")}`);
  return parts.join(" · ");
}
