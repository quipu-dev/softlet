/**
 * Pure projection from the flat record stream to turns, process rows and
 * one-line summaries. The same function runs for a live turn and for a
 * reloaded session, so both render identically.
 */
import type { Item, ToolImage } from "./types.js";

export type ThinkingRow = { kind: "thinking"; text: string; summary: string; time?: number };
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

export type ContextRow = {
  kind: "context";
  /** What the reader sees folded: "上下文装载", "项目约定已更新", "后台任务已结束". */
  title: string;
  /** Which version of the block this is; a turn made only of loads is its own thing. */
  mode: "load" | "update" | "event";
  /** The one line beside the title: which blocks, or what moved in them. */
  summary?: string;
  /** Exactly what the model read, tags and all. */
  text: string;
  time?: number;
};

export type ProcessRow = ThinkingRow | NoticeRow | ToolRow | ContextRow;

/** One finished piece of an answer; `time` is when the text stopped changing. */
export type AnswerBlock = {
  text: string;
  time?: number;
  /** The interrupted half of an answer: no finished message took it over. */
  draft?: boolean;
  /** Written by the resume that continued the block above it. */
  resumed?: boolean;
};

/**
 * One thing the turn shows, in the order it happened.
 *
 * A row is process chatter; text and sentences are bubbles. Both kinds of
 * bubble split the process area: a turn that says something, calls a tool and
 * says something again shows as block / bubble / block. That is the only rule,
 * and it is the same one for the model's own words and the reader's.
 */
export type TurnPiece =
  | { kind: "row"; row: ProcessRow }
  | { kind: "answer"; block: AnswerBlock }
  | { kind: "said"; text: string; time?: number };

export type TurnStatus = "running" | "pending" | "stopped" | "done" | "failed";

export type Turn = {
  index: number;
  running: boolean;
  status: TurnStatus;
  /** Why an unfinished turn waits, or why it was stopped/abandoned. */
  reason?: string;
  user?: string;
  /** Pictures the reader attached to this prompt. */
  userImages?: ToolImage[];
  /** Everything the turn shows, in order; the view groups the rows. */
  pieces: TurnPiece[];
  /**
   * This turn exists only to carry the blocks the session loaded before any
   * user message: it has no prompt, no tools and no answer, and its header says
   * so instead of "已完成 · 时长 · 步数".
   */
  loadOnly: boolean;
  /**
   * Sentences delivered after the model had stopped reading: the turn never
   * acted on them, so they are shown under its answer instead of inside it.
   */
  unread: Array<{ text: string; time?: number }>;
  startedAt?: number;
  endedAt?: number;
  steps: number;
  tools: string[];
};

/** The process rows of a turn, interjections included. */
export function rowsOfTurn(turn: Turn | undefined): ProcessRow[] {
  return (turn?.pieces ?? []).flatMap((piece) => (piece.kind === "row" ? [piece.row] : []));
}

/** The sentences the reader said mid-turn, in order. */
export function saidsOfTurn(turn: Turn | undefined): Array<{ text: string; time?: number }> {
  return (turn?.pieces ?? []).flatMap((piece) =>
    piece.kind === "said" ? [{ text: piece.text, ...(piece.time === undefined ? {} : { time: piece.time }) }] : []
  );
}

/** The finished answer blocks of a turn, in order. */
export function answersOfTurn(turn: Turn | undefined): AnswerBlock[] {
  return (turn?.pieces ?? []).flatMap((piece) => (piece.kind === "answer" ? [piece.block] : []));
}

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
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`;
  const total = Math.round(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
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
function openCallFor(pieces: TurnPiece[], open: number[], toolCallId: string | undefined): number | undefined {
  if (toolCallId === undefined) return open[0];
  return open.find((at) => {
    const row = toolRowAt(pieces, at);
    return row !== undefined && row.toolCallId === toolCallId;
  });
}

/** The tool row at one position, when that position holds one. */
function toolRowAt(pieces: TurnPiece[], at: number): ToolRow | undefined {
  const piece = pieces[at];
  return piece !== undefined && piece.kind === "row" && piece.row.kind === "tool" ? piece.row : undefined;
}

/** The folded face of one context block. */
function contextRowOf(item: Extract<Item, { kind: "context" }>): Omit<ContextRow, "kind"> {
  const change = item.change;
  const moved =
    change === undefined
      ? undefined
      : [change.added.length > 0 ? `新增 ${change.added.join("、")}` : "", change.removed.length > 0 ? `移除 ${change.removed.join("、")}` : ""]
          .filter((part) => part !== "")
          .join(" · ");
  const title =
    item.mode === "event" ? `${item.label}已结束` : item.mode === "update" ? `${item.label}已更新` : `${item.label}已装载`;
  // An event names itself inside the text; loaded blocks are named by the title.
  return {
    title: item.title ?? title,
    mode: item.mode,
    ...(moved === undefined || moved === "" ? {} : { summary: moved }),
    text: item.text,
    ...(item.time === undefined ? {} : { time: item.time })
  };
}

/**
 * The turn's pieces, in the order they happened: one pass over the stream.
 *
 * Thinking, tools, blocks and notices become rows; the model's text and the
 * reader's mid-turn sentences become bubbles. Both bubbles split the process
 * area, so the view never has to guess which stretch of work a sentence belongs
 * to — and a sentence that is a bubble while streaming stays one afterwards.
 */
function piecesOf(body: Item[], running: boolean): TurnPiece[] {
  const pieces: TurnPiece[] = [];
  /** Positions of tool rows whose call has no result yet, in dispatch order. */
  const open: number[] = [];
  for (const item of body) {
    if (item.kind === "thinking") {
      const text = reasoningText(item.text);
      if (text.trim() === "") continue;
      pieces.push({
        kind: "row",
        row: {
          kind: "thinking",
          text,
          summary: thinkingSummary(text, running),
          ...(item.time === undefined ? {} : { time: item.time })
        }
      });
      continue;
    }
    if (item.kind === "assistant") {
      // The model's own words are a bubble wherever they land, mid-turn
      // included.
      if (item.text.trim() === "") continue;
      pieces.push({
        kind: "answer",
        block: {
          text: item.text,
          ...(item.time === undefined ? {} : { time: item.time }),
          ...(item.draft === true ? { draft: true } : {}),
          ...(item.resumed === true ? { resumed: true } : {})
        }
      });
      continue;
    }
    if (item.kind === "notice") {
      pieces.push({
        kind: "row",
        row: { kind: "notice", text: item.text, ...(item.time === undefined ? {} : { time: item.time }) }
      });
      continue;
    }
    if (item.kind === "context") {
      pieces.push({ kind: "row", row: { kind: "context", ...contextRowOf(item) } });
      continue;
    }
    if (item.kind === "user") {
      // A sentence said mid-turn stays where it was said, as a bubble; one no
      // request ever carried is shown after the turn instead.
      if (item.read === false) continue;
      pieces.push({ kind: "said", text: item.text, ...(item.time === undefined ? {} : { time: item.time }) });
      continue;
    }
    if (item.kind !== "tool") continue;
    if (item.phase === "call") {
      pieces.push({
        kind: "row",
        row: {
          kind: "tool",
          name: item.name,
          summary: toolSummary(item.name, item.arguments),
          arguments: item.arguments,
          ...(item.toolCallId === undefined ? {} : { toolCallId: item.toolCallId }),
          ...(item.time === undefined ? {} : { time: item.time })
        }
      });
      open.push(pieces.length - 1);
      continue;
    }
    if (item.phase === "output") {
      // Live output belongs to the call that is still open: its own when the
      // record says which, else the one that started most recently. Only the
      // tail is kept: the full stream is in the spill file or the job log.
      const at = openCallFor(pieces, open, item.toolCallId) ?? open.at(-1);
      const row = at === undefined ? undefined : toolRowAt(pieces, at);
      if (row !== undefined) row.output = `${row.output ?? ""}${item.text}`.slice(-LIVE_OUTPUT_CHARS);
      continue;
    }
    const at = openCallFor(pieces, open, item.toolCallId);
    const row = at === undefined ? undefined : toolRowAt(pieces, at);
    if (at !== undefined && row !== undefined) {
      open.splice(open.indexOf(at), 1);
      row.ok = item.ok;
      row.preview = item.preview;
      if (item.image !== undefined) row.image = item.image;
      if (item.sourcePath !== undefined) row.sourcePath = item.sourcePath;
      continue;
    }
    // A result whose call is not in this stretch of the log still has to show.
    pieces.push({
      kind: "row",
      row: {
        kind: "tool",
        name: item.name,
        summary: "",
        arguments: {},
        ...(item.toolCallId === undefined ? {} : { toolCallId: item.toolCallId }),
        ok: item.ok,
        preview: item.preview,
        ...(item.image === undefined ? {} : { image: item.image }),
        ...(item.sourcePath === undefined ? {} : { sourcePath: item.sourcePath })
      }
    });
  }
  // A closed turn cannot still be running a tool: a row left open was cut off.
  // Saying so beats a spinner that never stops, and it also covers sessions
  // whose process died before it could write the ending itself.
  if (!running) {
    for (const at of open) {
      const row = toolRowAt(pieces, at);
      if (row === undefined) continue;
      row.ok = false;
      row.preview ??= INTERRUPTED_RESULT;
    }
  }
  return pieces;
}

/**
 * Where a block row joins the transcript.
 *
 * A load happens before the prompt it belongs to, so it sits above it — even
 * when it arrives live, after the page has already shown the prompt. A
 * replacement or an event happened between two steps of the running turn, so it
 * belongs where it happened: at the end.
 */
export function placeContextRow(items: Item[], row: Item & { kind: "context" }): Item[] {
  if (row.mode !== "load") return [...items, row];
  let prompt = -1;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item !== undefined && item.kind === "user" && item.steered !== true) {
      prompt = index;
      break;
    }
  }
  // Straight above the prompt: blocks arrive in load order, so each one lands
  // under the previous one and the prompt keeps sliding down.
  return [...items.slice(0, prompt), row, ...items.slice(prompt)];
}

/** Fold the flat stream into turns: one per user message, trailing answer outside the process. */
type UserItem = Extract<Item, { kind: "user" }>;

type Draft = {
  user?: UserItem;
  body: Item[];
};

export function groupTurns(items: Item[], streaming: boolean): Turn[] {
  const drafts: Draft[] = [];
  let user: UserItem | undefined;
  let body: Item[] = [];
  /** A lifecycle start written before its prompt belongs to the next turn. */
  let starts: Item[] = [];
  for (const item of items) {
    if (item.kind === "turn" && item.event === "start") {
      starts.push(item);
      continue;
    }
    if (item.kind === "user") {
      // A steering message is not a new turn: it belongs to the turn it
      // interrupted, so it stays in that turn's stream — at the position it
      // was said, where the process blocks split.
      if (item.steered === true && user !== undefined) {
        body.push(item);
        continue;
      }
      drafts.push({ user, body });
      user = item;
      body = starts;
      starts = [];
      continue;
    }
    body.push(item);
  }
  drafts.push({ user, body });

  const leading = drafts[0];
  if (leading !== undefined && leading.user === undefined && leading.body.length === 0) drafts.shift();

  return drafts.map((draft, index) => buildTurn(draft, index, streaming && index === drafts.length - 1));
}

function buildTurn(draft: Draft, index: number, running: boolean): Turn {
  // Lifecycle records are durable facts; `running` is only today's liveness
  // signal. A closed turn stays closed, and an interrupted one stays pending
  // until a resume record or a new terminal decision arrives.
  let seenLifecycle = false;
  let end: { status: string; reason?: string } | undefined;
  let interruptedReason: string | undefined;
  let abandonReason: string | undefined;
  for (const item of draft.body) {
    if (item.kind !== "turn") continue;
    seenLifecycle = true;
    switch (item.event) {
      case "start":
      case "resume":
        end = undefined;
        interruptedReason = undefined;
        abandonReason = undefined;
        break;
      case "interrupt":
        interruptedReason = item.reason;
        break;
      case "end":
        end = {
          status: item.status ?? "done",
          ...(item.reason === undefined ? {} : { reason: item.reason })
        };
        break;
      case "abandon":
        abandonReason = item.reason ?? "unknown";
        break;
    }
  }
  const stoppedNotice = draft.body.some(
    (item) => item.kind === "notice" && /未完成|中止|已停止/.test(item.text)
  );
  let status: TurnStatus;
  let reason: string | undefined;
  if (abandonReason !== undefined) {
    status = "stopped";
    reason = abandonReason;
  } else if (end !== undefined) {
    reason = end.reason ?? interruptedReason;
    if (end.status === "interrupted") {
      // Only crash and reload continue automatically; a user restart leaves
      // the turn stopped (reason "restart" → 未续跑) for the reader to resume.
      status = reason === "crash" || reason === "reload" ? "pending" : "stopped";
    } else {
      status = end.status === "failed" ? "failed" : "done";
    }
  } else if (seenLifecycle) {
    status = running ? "running" : "pending";
    reason = interruptedReason;
  } else {
    // Old logs have no lifecycle records; keep the notice-based fallback.
    status = running ? "running" : stoppedNotice ? "stopped" : "done";
  }
  if (status === "pending" && running) status = "running";
  const active = status === "running";
  const pieces = piecesOf(draft.body, active);
  const rows = pieces.flatMap((piece) => (piece.kind === "row" ? [piece.row] : []));
  const unread = draft.body.flatMap((item) =>
    item.kind === "user" && item.steered === true && item.read === false
      ? [{ text: item.text, ...(item.time === undefined ? {} : { time: item.time }) }]
      : []
  );
  const times = draft.body.map((item) => item.time).filter((time): time is number => typeof time === "number");
  const calls = draft.body.filter((item): item is Extract<Item, { kind: "tool"; phase: "call" }> =>
    item.kind === "tool" && item.phase === "call"
  );
  // Start at the prompt, not the first token: the reader asked how long the
  // model has been working, including the wait before anything came back.
  const startedAt = draft.user?.time ?? times[0];
  const endedAt = times[times.length - 1];

  return {
    index,
    running: active,
    status,
    ...(reason === undefined ? {} : { reason }),
    ...(draft.user === undefined ? {} : { user: draft.user.text }),
    loadOnly:
      draft.user === undefined &&
      rows.length > 0 &&
      rows.every((row) => row.kind === "context" && row.mode === "load"),
    ...(draft.user?.images === undefined || draft.user.images.length === 0 ? {} : { userImages: draft.user.images }),
    pieces,
    unread,
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(endedAt === undefined ? {} : { endedAt }),
    steps: calls.length,
    tools: [...new Set(calls.map((call) => call.name))]
  };
}

/** The collapsed header: state, duration, size of the work. */
export function turnLabel(turn: Turn): string {
  return turnLabelParts(turn).join(" · ");
}

/** What a header part says and how important it is: tools shrink first. */
export type TurnLabelPart = {
  text: string;
  kind: "state" | "duration" | "steps" | "tools";
};

/** The same facts as separate parts, so the view can draw the separators as layout. */
export function turnLabelEntries(turn: Turn): TurnLabelPart[] {
  const state =
    turn.status === "running"
      ? "正在执行"
      : turn.status === "pending"
        ? turn.reason === "reload"
          ? "热替换中 · 等待续跑"
          : turn.reason === "crash"
            ? "意外中断 · 等待续跑"
            : "等待续跑"
        : turn.status === "stopped"
          ? turn.reason === undefined || turn.reason === "user"
            ? "已停止"
            : "未续跑"
          : turn.status === "failed"
            ? "未完成"
            : "已完成";
  const parts: TurnLabelPart[] = [{ text: state, kind: "state" }];
  const duration =
    turn.startedAt === undefined || turn.endedAt === undefined ? undefined : formatDuration(Math.max(0, turn.endedAt - turn.startedAt));
  if (duration !== undefined && turn.status !== "running") parts.push({ text: duration, kind: "duration" });
  if (turn.steps > 0) parts.push({ text: `${turn.steps} 步`, kind: "steps" });
  if (turn.tools.length > 0) parts.push({ text: `${turn.tools.map(toolTitle).join("、")}`, kind: "tools" });
  return parts;
}

/** The header parts as plain strings; `turnLabelEntries` carries their weights. */
export function turnLabelParts(turn: Turn): string[] {
  return turnLabelEntries(turn).map((part) => part.text);
}
