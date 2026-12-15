/**
 * Session records → what the shell renders.
 *
 * A streaming turn writes `assistant/partial` snapshots so a page that reloads
 * mid-turn still shows the text generated so far. A finished `message/assistant`
 * owns its draft: once it exists the draft is dropped, so text never doubles.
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

export function historyItems(records: SessionRecord[]): HistoryItem[] {
  const items = projectItems(records, readSeqsOf(records));
  // The rules the model reads first are the last thing that should be hidden.
  // The log keeps every snapshot (a reload appends one), so only the newest is
  // shown, and it is shown before everything else regardless of where the
  // record landed.
  const prompt = records.filter((record) => record.type === "session/prompt").at(-1);
  const text = typeof prompt?.data.text === "string" ? prompt.data.text : "";
  if (text !== "") {
    items.unshift({
      kind: "context",
      block: "system_prompt",
      label: "系统提示词",
      title: "系统提示词",
      mode: "load",
      text,
      time: prompt?.time
    });
  }
  return items;
}

function projectItems(records: SessionRecord[], readSeqs: Set<number> | undefined): HistoryItem[] {
  const finished = new Set<string>();
  for (const record of records) {
    if (record.type === "message/assistant" && typeof record.data.draftId === "string") {
      finished.add(record.data.draftId);
    }
  }
  /** Steering sentences by record, so a request can place the ones it carried. */
  const steers = new Map<number, SessionRecord>();
  for (const record of records) {
    if (record.type === "message/user" && record.data.steer === true) steers.set(record.seq, record);
  }
  /** The sentences already shown at the request that first carried them. */
  const placedSteers = new Set<number>();

  const items: HistoryItem[] = [];
  const drafts = new Map<string, Draft>();
  /** After a `turn/resume`, the drafts it produces are a continuation. */
  let resumed = false;
  /** Ids of the last assistant message's calls, waiting for their `tool/call`. */
  let batch: string[] = [];
  /** Results still waiting for the `message/tool` that names them, in order. */
  const unnamed: HistoryItem[] = [];
  /**
   * The last answer text this projection emitted. A finished assistant message
   * and the turn's final `turn/assistant` carry the same words; the transcript
   * shows them once. Scoped to one turn, so two turns may answer identically.
   */
  let lastAnswer = "";

  for (const record of records) {
    if (record.type === "turn/start") {
      // Kept as a lifecycle item so the transcript can tell an open turn from
      // an old log that never wrote one. Grouping attaches it to the next user
      // message, which is the turn it starts.
      items.push({ kind: "turn", event: "start", time: record.time });
      resumed = false;
      batch = [];
      lastAnswer = "";
      continue;
    }
    if (record.type === "turn/resume") {
      items.push({ kind: "turn", event: "resume", time: record.time });
      resumed = true;
      continue;
    }
    // A steering sentence enters the transcript where a request first carried
    // it, not where the reader typed it. The log keeps the delivery record in
    // place; only the projection moves the sentence to the request boundary.
    if (record.type === "turn/request") {
      const seqs = record.data.seqs;
      if (readSeqs !== undefined && Array.isArray(seqs)) {
        for (const seq of seqs) {
          if (typeof seq !== "number" || placedSteers.has(seq)) continue;
          const steer = steers.get(seq);
          if (steer === undefined || !readSeqs.has(seq)) continue;
          const item = historyItem(steer, readSeqs);
          if (item !== undefined) items.push(item);
          placedSteers.add(seq);
        }
      }
      continue;
    }
    // Older logs may have a prompt without `turn/start`; the prompt still
    // marks a new turn, so a repeated answer is not swallowed as a duplicate.
    if (record.type === "turn/user") lastAnswer = "";
    if (record.type === "assistant/partial") {
      const key = typeof record.data.draftId === "string" ? record.data.draftId : "";
      if (key === "" || finished.has(key)) continue;
      const text = typeof record.data.text === "string" ? record.data.text : "";
      const thinking = typeof record.data.thinking === "string" ? record.data.thinking : "";
      const held = drafts.get(key);

      if (held === undefined) {
        const next: Draft = {
          text: { kind: "assistant", text, time: record.time, draft: true, ...(resumed ? { resumed: true } : {}) },
          placed: false
        };
        if (thinking !== "") {
          next.thinking = { kind: "thinking", text: thinking, time: record.time, draft: true };
          items.push(next.thinking);
        }
        placeDraft(items, next);
        drafts.set(key, next);
        continue;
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
      continue;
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
        lastAnswer = text;
      }
      batch = batchIds(record.data.toolCalls);
      continue;
    }
    // A turn that was cut off has no `turn/assistant`; when it does have one it
    // repeats the last message, which is already above.
    if (record.type === "turn/assistant") {
      const text = typeof record.data.text === "string" ? record.data.text : "";
      if (text !== "" && text !== lastAnswer) {
        items.push({ kind: "assistant", text, time: record.time });
        lastAnswer = text;
      }
      continue;
    }
    // The results are written together first, then the messages that name them:
    // pair them in order, preferring the same tool name. A record that already
    // carries an id keeps it — the id space of `tool/*` and of the message
    // stream is not the same, and mixing the two is what makes every row in a
    // batch miss its result.
    if (record.type === "message/tool") {
      const id = typeof record.data.toolCallId === "string" ? record.data.toolCallId : "";
      const name = typeof record.data.name === "string" ? record.data.name : "";
      if (id === "") continue;
      const at = unnamed.findIndex((result) => result.name === name);
      const named = at === -1 ? unnamed.shift() : unnamed.splice(at, 1)[0];
      if (named !== undefined && named.toolCallId === undefined) named.toolCallId = id;
      continue;
    }
    // A sentence a request carried is emitted at that request (above), so its
    // delivery record must not also become a row of its own.
    if (record.type === "message/user" && record.data.steer === true && readSeqs?.has(record.seq) === true) {
      continue;
    }
    const item = historyItem(record, readSeqs);
    if (item === undefined) continue;
    // Sessions written before `tool/*` records carried an id still have one in
    // the message stream: the assistant message lists its calls in dispatch
    // order. Without it a batch could only be paired by position, and one call
    // cut off mid-run would shift every later row onto the wrong command.
    if (item.phase === "call") {
      // The cursor advances per call record, so a batch that is only partly
      // written by the old code still lines up.
      const id = batch.shift();
      if (id !== undefined && item.toolCallId === undefined) item.toolCallId = id;
      items.push(item);
      continue;
    }
    if (item.phase === "result") unnamed.push(item);
    items.push(item);
  }

  return items;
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
