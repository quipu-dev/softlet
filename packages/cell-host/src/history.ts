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

export function historyItems(records: SessionRecord[]): HistoryItem[] {
  const finished = new Set<string>();
  for (const record of records) {
    if (record.type === "message/assistant" && typeof record.data.draftId === "string") {
      finished.add(record.data.draftId);
    }
  }

  const items: HistoryItem[] = [];
  const drafts = new Map<string, { text: HistoryItem; thinking?: HistoryItem }>();
  /** After a `turn/resume`, the drafts it produces are a continuation. */
  let resumed = false;

  for (const record of records) {
    if (record.type === "turn/start") {
      resumed = false;
      continue;
    }
    if (record.type === "turn/resume") {
      resumed = true;
      continue;
    }
    if (record.type === "assistant/partial") {
      const key = typeof record.data.draftId === "string" ? record.data.draftId : "";
      if (key === "" || finished.has(key)) continue;
      const text = typeof record.data.text === "string" ? record.data.text : "";
      const thinking = typeof record.data.thinking === "string" ? record.data.thinking : "";
      const held = drafts.get(key);

      if (held === undefined) {
        const next: { text: HistoryItem; thinking?: HistoryItem } = {
          text: { kind: "assistant", text, time: record.time, draft: true, ...(resumed ? { resumed: true } : {}) }
        };
        if (thinking !== "") {
          next.thinking = { kind: "thinking", text: thinking, time: record.time, draft: true };
          items.push(next.thinking);
        }
        items.push(next.text);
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
          items.splice(items.indexOf(held.text), 0, held.thinking);
        } else {
          held.thinking.text = `${String(held.thinking.text)}${thinking}`;
          held.thinking.time = record.time;
        }
      }
      continue;
    }

    // Reasoning rides on the finished message; the reader sees it before the
    // answer, the same way it appeared while the turn was running. This holds
    // even when the message itself has no history item of its own.
    if (record.type === "message/assistant") {
      const reasoning = typeof record.data.reasoning === "string" ? record.data.reasoning : "";
      if (reasoning !== "") items.push({ kind: "thinking", text: reasoning, time: record.time });
    }
    const item = historyItem(record);
    if (item !== undefined) items.push(item);
  }

  return items;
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
    case "turn/assistant":
      return typeof record.data.text === "string" && record.data.text !== ""
        ? { kind: "assistant", text: record.data.text, time }
        : undefined;
    case "tool/call":
      return {
        kind: "tool",
        phase: "call",
        name: typeof record.data.name === "string" ? record.data.name : "tool",
        arguments: record.data.arguments ?? {},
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
