/**
 * Session records → what the shell renders.
 *
 * A streaming turn writes `assistant/partial` snapshots so a page that reloads
 * mid-turn still shows the text generated so far. A finished `message/assistant`
 * owns its draft: once it exists the draft is dropped, so text never doubles.
 *
 * The projection is also the transport: a caller that already holds a prefix of
 * the transcript passes its cursor back and gets only what came after the last
 * completed turn (`historyDelta`). A turn that has ended never projects
 * differently again, so that prefix is the unit that can be reused.
 */
import type { SessionRecord } from "@softlet/session";

/** A stored image reference, or the `{path, mime}` shape older sessions wrote. */
function imageOf(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.id === "string" && typeof record.mediaType === "string") {
    return {
      id: record.id,
      mediaType: record.mediaType,
      ...(typeof record.width === "number" ? { width: record.width } : {}),
      ...(typeof record.height === "number" ? { height: record.height } : {})
    };
  }
  if (typeof record.path === "string" && typeof record.mime === "string") {
    return { path: record.path, mime: record.mime };
  }
  return undefined;
}

function imageList(value: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(value)) return undefined;
  const images = value.map(imageOf).filter((image): image is Record<string, unknown> => image !== undefined);
  return images.length === 0 ? undefined : images;
}

export type HistoryItem = Record<string, unknown>;

/** How a context record is named in the transcript. */
const BLOCK_LABELS: Record<string, string> = {
  cell_identity: "细胞身份",
  project_instructions: "项目约定",
  tool_catalog: "工具目录",
  job: "后台任务"
};

/** How a block is named on screen; one place decides it. */
export function blockLabel(name: string): string {
  return BLOCK_LABELS[name] ?? name;
}

/** A named change of names inside a block, kept for the row's summary. */
function nameChangeOf(value: unknown): { added: string[]; removed: string[] } | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as { added?: unknown; removed?: unknown };
  const list = (entry: unknown): string[] =>
    Array.isArray(entry) ? entry.filter((name): name is string => typeof name === "string") : [];
  return { added: list(record.added), removed: list(record.removed) };
}

/** A draft of one streaming answer, and whether its text is in `items` yet. */
type Draft = { text: HistoryItem; thinking?: HistoryItem; placed: boolean };

/**
 * A draft becomes a bubble only once it has text: a step that has streamed
 * nothing but reasoning is a thinking row, not an empty answer. Keeping the
 * empty one would show a bubble (and its "interrupted here" mark) under every
 * thinking block of a turn that is still running.
 */
function placeDraft(items: HistoryItem[], draft: Draft): void {
  if (draft.placed || String(draft.text.text) === "") return;
  const after = draft.thinking === undefined ? -1 : items.indexOf(draft.thinking);
  if (after === -1) items.push(draft.text);
  else items.splice(after + 1, 0, draft.text);
  draft.placed = true;
}

/**
 * The seqs some request carried to the model, or `undefined` when this log has
 * no `turn/request` records at all (sessions written before they existed).
 */
function readSeqsOf(records: SessionRecord[]): Set<number> | undefined {
  let seen = false;
  const listed = new Set<number>();
  for (const record of records) {
    if (record.type !== "turn/request") continue;
    seen = true;
    const seqs = record.data.seqs;
    if (!Array.isArray(seqs)) continue;
    for (const seq of seqs) {
      if (typeof seq === "number") listed.add(seq);
    }
  }
  return seen ? listed : undefined;
}

/**
 * What one request needs to bring a page's transcript up to date.
 *
 * `head` is always whole: it is small and can move when a new prompt is
 * recorded. `prefix` is how many body items the caller already holds and
 * `items` is the body from there on; `cursor` is the last record covered, to be
 * passed back as `after` next time.
 */
export type HistoryDelta = {
  head: HistoryItem[];
  prefix: number;
  items: HistoryItem[];
  cursor: number;
};

/** The prompt snapshot sits above everything, whatever the log order. */
function headOf(records: SessionRecord[]): HistoryItem[] {
  // The rules the model reads first are the last thing that should be hidden.
  // The log keeps every snapshot (a reload appends one), so only the newest is
  // shown, and it is shown before everything else regardless of where the
  // record landed.
  const prompt = records.filter((record) => record.type === "session/prompt").at(-1);
  const text = typeof prompt?.data.text === "string" ? prompt.data.text : "";
  if (text === "") return [];
  return [
    {
      kind: "context",
      block: "system_prompt",
      label: "系统提示词",
      title: "系统提示词",
      mode: "load",
      text,
      time: prompt?.time
    }
  ];
}

function cursorOf(records: SessionRecord[]): number {
  return records.at(-1)?.seq ?? 0;
}

export function historyItems(records: SessionRecord[]): HistoryItem[] {
  return [...headOf(records), ...historyDelta(records).items];
}

/**
 * Project the log, optionally reusing what the caller already has.
 *
 * A completed turn is the unit that never changes again: everything up to a
 * `turn/end` projects the same way no matter what lands later. That is the only
 * boundary offered, and only when nothing there is half-paired — a result still
 * waiting for its `message/tool`, or call ids waiting for their `tool/call` —
 * because those are the state a later record can still rewrite.
 */
export function historyDelta(records: SessionRecord[], after?: number): HistoryDelta {
  const pre = prepassOf(records);
  const head = headOf(records);
  const cursor = cursorOf(records);
  const state = emptyState();
  const found: { boundary?: Boundary } = {};
  fold(records, 0, state, pre, (index) => {
    const record = records[index]!;
    if (after === undefined || after <= 0) return;
    if (record.type !== "turn/end" || record.seq > after) return;
    if (state.unnamed.length > 0 || state.batch.length > 0) return;
    found.boundary = {
      from: index + 1,
      items: state.items.length,
      tail: {
        items: [],
        drafts: new Map(),
        unnamed: [],
        batch: [],
        resumed: state.resumed,
        lastAnswer: state.lastAnswer,
        placedSteers: new Set(state.placedSteers)
      }
    };
    // The prefix is frozen from here: a finished turn's drafts cannot continue,
    // and dropping them keeps the rest of this pass equal to the tail fold.
    state.drafts.clear();
  });
  const boundary = found.boundary;
  if (boundary === undefined) return { head, prefix: 0, items: state.items, cursor };
  fold(records, boundary.from, boundary.tail, pre);
  return { head, prefix: boundary.items, items: boundary.tail.items, cursor };
}

/** Where a reusable prefix ends and the state the tail fold continues from. */
type Boundary = { from: number; items: number; tail: FoldState };

type FoldState = {
  items: HistoryItem[];
  drafts: Map<string, Draft>;
  /** Results still waiting for the `message/tool` that names them, in order. */
  unnamed: HistoryItem[];
  /** Ids of the last assistant message's calls, waiting for their `tool/call`. */
  batch: string[];
  /** After a `turn/resume`, the drafts it produces are a continuation. */
  resumed: boolean;
  /**
   * The last answer text this projection emitted. A finished assistant message
   * and the turn's final `turn/assistant` carry the same words; the transcript
   * shows them once. Scoped to one turn, so two turns may answer identically.
   */
  lastAnswer: string;
  /** The sentences already shown at the request that first carried them. */
  placedSteers: Set<number>;
};

/** Everything the fold reads that does not change as it goes. */
type Prepass = {
  readSeqs: Set<number> | undefined;
  /** Steering sentences by record, so a request can place the ones it carried. */
  steers: Map<number, SessionRecord>;
  /** Drafts a finished message owns. */
  finished: Set<string>;
};

function prepassOf(records: SessionRecord[]): Prepass {
  const steers = new Map<number, SessionRecord>();
  const finished = new Set<string>();
  for (const record of records) {
    if (record.type === "message/user" && record.data.steer === true) steers.set(record.seq, record);
    if (record.type === "message/assistant" && typeof record.data.draftId === "string") {
      finished.add(record.data.draftId);
    }
  }
  return { readSeqs: readSeqsOf(records), steers, finished };
}

function emptyState(): FoldState {
  return {
    items: [],
    drafts: new Map(),
    unnamed: [],
    batch: [],
    resumed: false,
    lastAnswer: "",
    placedSteers: new Set()
  };
}

/** Fold records[from..] into `state`, calling `onRecord` after each record. */
function fold(
  records: SessionRecord[],
  from: number,
  state: FoldState,
  pre: Prepass,
  onRecord?: (index: number) => void
): void {
  for (let index = from; index < records.length; index += 1) {
    step(records[index]!, state, pre);
    onRecord?.(index);
  }
}

function step(record: SessionRecord, state: FoldState, pre: Prepass): void {
  const { items, drafts, unnamed } = state;
  const { readSeqs, steers, finished } = pre;
  if (record.type === "turn/start") {
    // Kept as a lifecycle item so the transcript can tell an open turn from
    // an old log that never wrote one. Grouping attaches it to the next user
    // message, which is the turn it starts.
    items.push({ kind: "turn", event: "start", time: record.time });
    state.resumed = false;
    state.batch = [];
    state.lastAnswer = "";
    return;
  }
  if (record.type === "turn/resume") {
    items.push({ kind: "turn", event: "resume", time: record.time });
    state.resumed = true;
    return;
  }
  // A steering sentence enters the transcript where a request first carried
  // it, not where the reader typed it. The log keeps the delivery record in
  // place; only the projection moves the sentence to the request boundary.
  if (record.type === "turn/request") {
    const seqs = record.data.seqs;
    if (readSeqs !== undefined && Array.isArray(seqs)) {
      for (const seq of seqs) {
        if (typeof seq !== "number" || state.placedSteers.has(seq)) continue;
        const steer = steers.get(seq);
        if (steer === undefined || !readSeqs.has(seq)) continue;
        const item = historyItem(steer, readSeqs);
        if (item !== undefined) items.push(item);
        state.placedSteers.add(seq);
      }
    }
    return;
  }
  // Older logs may have a prompt without `turn/start`; the prompt still
  // marks a new turn, so a repeated answer is not swallowed as a duplicate.
  if (record.type === "turn/user") state.lastAnswer = "";
  if (record.type === "assistant/partial") {
    const key = typeof record.data.draftId === "string" ? record.data.draftId : "";
    if (key === "" || finished.has(key)) return;
    const text = typeof record.data.text === "string" ? record.data.text : "";
    const thinking = typeof record.data.thinking === "string" ? record.data.thinking : "";
    const held = drafts.get(key);

    if (held === undefined) {
      const next: Draft = {
        text: { kind: "assistant", text, time: record.time, draft: true, ...(state.resumed ? { resumed: true } : {}) },
        placed: false
      };
      if (thinking !== "") {
        next.thinking = { kind: "thinking", text: thinking, time: record.time, draft: true };
        items.push(next.thinking);
      }
      placeDraft(items, next);
      drafts.set(key, next);
      return;
    }

    held.text.text = `${String(held.text.text)}${text}`;
    // The draft's time is when it last moved, so a bubble shown from a draft
    // dates itself like the finished message will.
    held.text.time = record.time;
    if (thinking !== "") {
      if (held.thinking === undefined) {
        held.thinking = { kind: "thinking", text: thinking, time: record.time, draft: true };
        // Thinking goes above the text it belongs to, whether or not that
        // text has said anything yet.
        if (held.placed) items.splice(items.indexOf(held.text), 0, held.thinking);
        else items.push(held.thinking);
      } else {
        held.thinking.text = `${String(held.thinking.text)}${thinking}`;
        held.thinking.time = record.time;
      }
    }
    placeDraft(items, held);
    return;
  }

  // Reasoning rides on the finished message; the reader sees it before the
  // answer, the same way it appeared while the turn was running.
  if (record.type === "message/assistant") {
    const reasoning = typeof record.data.reasoning === "string" ? record.data.reasoning : "";
    if (reasoning !== "") items.push({ kind: "thinking", text: reasoning, time: record.time });
    // The message's own text used to reach the transcript only through the
    // turn's final `turn/assistant`; text spoken between two tool calls had
    // no carrier at all and vanished on reload. Every message speaks once.
    const text = typeof record.data.text === "string" ? record.data.text : "";
    if (text.trim() !== "") {
      items.push({ kind: "assistant", text, time: record.time });
      state.lastAnswer = text;
    }
    state.batch = batchIds(record.data.toolCalls);
    return;
  }
  // A turn that was cut off has no `turn/assistant`; when it does have one it
  // repeats the last message, which is already above.
  if (record.type === "turn/assistant") {
    const text = typeof record.data.text === "string" ? record.data.text : "";
    if (text !== "" && text !== state.lastAnswer) {
      items.push({ kind: "assistant", text, time: record.time });
      state.lastAnswer = text;
    }
    return;
  }
  // The results are written together first, then the messages that name them:
  // pair them in order, preferring the same tool name. A record that already
  // carries an id keeps it — the id space of `tool/*` and of the message
  // stream is not the same, and mixing the two is what makes every row in a
  // batch miss its result.
  if (record.type === "message/tool") {
    const id = typeof record.data.toolCallId === "string" ? record.data.toolCallId : "";
    const name = typeof record.data.name === "string" ? record.data.name : "";
    if (id === "") return;
    const at = unnamed.findIndex((result) => result.name === name);
    const named = at === -1 ? unnamed.shift() : unnamed.splice(at, 1)[0];
    if (named !== undefined && named.toolCallId === undefined) named.toolCallId = id;
    return;
  }
  // A sentence a request carried is emitted at that request (above), so its
  // delivery record must not also become a row of its own.
  if (record.type === "message/user" && record.data.steer === true && readSeqs?.has(record.seq) === true) {
    return;
  }
  const item = historyItem(record, readSeqs);
  if (item === undefined) return;
  // Sessions written before `tool/*` records carried an id still have one in
  // the message stream: the assistant message lists its calls in dispatch
  // order. Without it a batch could only be paired by position, and one call
  // cut off mid-run would shift every later row onto the wrong command.
  if (item.phase === "call") {
    // The cursor advances per call record, so a batch that is only partly
    // written by the old code still lines up.
    const id = state.batch.shift();
    if (id !== undefined && item.toolCallId === undefined) item.toolCallId = id;
    items.push(item);
    return;
  }
  if (item.phase === "result") unnamed.push(item);
  items.push(item);
}

/** The provider ids of a `message/assistant`'s calls, in dispatch order. */
function batchIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const id = (entry as { id?: unknown }).id;
    if (typeof id === "string" && id !== "") ids.push(id);
  }
  return ids;
}

function historyItem(record: SessionRecord, readSeqs: Set<number> | undefined): HistoryItem | undefined {
  const time = record.time;
  switch (record.type) {
    case "turn/user": {
      const images = imageList(record.data.images);
      const text = typeof record.data.text === "string" ? record.data.text : "";
      if (text === "" && images === undefined) return undefined;
      return { kind: "user", text, time, ...(images === undefined ? {} : { images }) };
    }
    case "message/user": {
      // An ordinary prompt reaches the transcript as `turn/user`, which the turn
      // grouping already shows. Only a steering message is its own row.
      if (record.data.steer !== true) return undefined;
      const images = imageList(record.data.images);
      const text = typeof record.data.text === "string" ? record.data.text : "";
      if (text === "" && images === undefined) return undefined;
      // Delivered is not the same as read: only a request that lists this
      // record carried it to the model. Undefined means the log predates
      // `turn/request` records, and nothing is claimed about it.
      return {
        kind: "user",
        seq: record.seq,
        text,
        steered: true,
        ...(readSeqs === undefined ? {} : { read: readSeqs.has(record.seq) }),
        time,
        ...(images === undefined ? {} : { images })
      };
    }
    case "message/context": {
      // Every block the model reads is shown, loaded or replaced: what enters
      // the context should not be invisible to the reader. An event is a
      // `message/context` too, and carries no version.
      const name = typeof record.data.block === "string" ? record.data.block : "";
      const text = typeof record.data.text === "string" ? record.data.text : "";
      if (text === "") return undefined;
      const change = nameChangeOf(record.data.change);
      return {
        kind: "context",
        block: name,
        label: blockLabel(name),
        mode: record.data.mode === "update" || record.data.mode === "event" ? record.data.mode : "load",
        text,
        ...(change === undefined ? {} : { change }),
        time
      };
    }
    case "tool/call":
      return {
        kind: "tool",
        phase: "call",
        name: typeof record.data.name === "string" ? record.data.name : "tool",
        arguments: record.data.arguments ?? {},
        ...(typeof record.data.toolCallId === "string" ? { toolCallId: record.data.toolCallId } : {}),
        time
      };
    case "tool/result": {
      const image = imageOf(record.data.image);
      return {
        kind: "tool",
        phase: "result",
        name: typeof record.data.name === "string" ? record.data.name : "tool",
        ok: record.data.ok === true,
        preview: typeof record.data.preview === "string" ? record.data.preview : "",
        ...(typeof record.data.toolCallId === "string" ? { toolCallId: record.data.toolCallId } : {}),
        ...(image === undefined ? {} : { image }),
        ...(typeof record.data.sourcePath === "string" ? { sourcePath: record.data.sourcePath } : {}),
        time
      };
    }
    case "turn/interrupt":
      return {
        kind: "turn",
        event: "interrupt",
        ...(typeof record.data.reason === "string" ? { reason: record.data.reason } : {}),
        time
      };
    case "turn/end":
      return {
        kind: "turn",
        event: "end",
        ...(typeof record.data.status === "string" ? { status: record.data.status } : {}),
        ...(typeof record.data.reason === "string" ? { reason: record.data.reason } : {}),
        time
      };
    case "turn/abandon":
      return {
        kind: "turn",
        event: "abandon",
        ...(typeof record.data.reason === "string" ? { reason: record.data.reason } : {}),
        time
      };
    case "message/notice":
      return { kind: "notice", text: typeof record.data.text === "string" ? record.data.text : "", time };
    case "usage": {
      const number = (key: string): number | undefined =>
        typeof record.data[key] === "number" ? (record.data[key] as number) : undefined;
      return {
        kind: "usage",
        input: number("input"),
        output: number("output"),
        total: number("total"),
        cacheRead: number("cacheRead"),
        cacheWrite: number("cacheWrite"),
        uncached: number("uncached"),
        reasoning: number("reasoning"),
        ...(record.data.estimated === true ? { estimated: true } : {}),
        ...(typeof record.data.model === "string" ? { model: record.data.model } : {}),
        time
      };
    }
    default:
      return undefined;
  }
}
