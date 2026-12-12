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

export function historyItems(records: SessionRecord[]): HistoryItem[] {
  const finished = new Set<string>();
  for (const record of records) {
    if (record.type === "message/assistant" && typeof record.data.draftId === "string") {
      finished.add(record.data.draftId);
    }
  }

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
      resumed = false;
      batch = [];
      lastAnswer = "";
      continue;
    }
    if (record.type === "turn/resume") {
      resumed = true;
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
    const item = historyItem(record);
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

function historyItem(record: SessionRecord): HistoryItem | undefined {
  const time = record.time;
  switch (record.type) {
    case "turn/user": {
      const images = imageList(record.data.images);
      const text = typeof record.data.text === "string" ? record.data.text : "";
      if (text === "" && images === undefined) return undefined;
      return { kind: "user", text, time, ...(images === undefined ? {} : { images }) };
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
