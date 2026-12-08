/**
 * Session records → what the shell renders.
 *
 * A streaming turn writes `assistant/partial` snapshots so a page that reloads
 * mid-turn still shows the text generated so far. A finished `message/assistant`
 * owns its draft: once it exists the draft is dropped, so text never doubles.
 */
import type { SessionRecord } from "@softlet/session";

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

  for (const record of records) {
    if (record.type === "assistant/partial") {
      const key = typeof record.data.draftId === "string" ? record.data.draftId : "";
      if (key === "" || finished.has(key)) continue;
      const text = typeof record.data.text === "string" ? record.data.text : "";
      const thinking = typeof record.data.thinking === "string" ? record.data.thinking : "";
      const held = drafts.get(key);

      if (held === undefined) {
        const next: { text: HistoryItem; thinking?: HistoryItem } = {
          text: { kind: "assistant", text, time: record.time, draft: true }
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
      if (thinking !== "") {
        if (held.thinking === undefined) {
          held.thinking = { kind: "thinking", text: thinking, time: record.time, draft: true };
          items.splice(items.indexOf(held.text), 0, held.thinking);
        } else {
          held.thinking.text = `${String(held.thinking.text)}${thinking}`;
        }
      }
      continue;
    }

    const item = historyItem(record);
    if (item !== undefined) items.push(item);
  }

  return items;
}

function historyItem(record: SessionRecord): HistoryItem | undefined {
  const time = record.time;
  switch (record.type) {
    case "turn/user":
      return typeof record.data.text === "string" && record.data.text !== ""
        ? { kind: "user", text: record.data.text, time }
        : undefined;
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
      const image = record.data.image as { path?: unknown; mime?: unknown } | undefined;
      return {
        kind: "tool",
        phase: "result",
        name: typeof record.data.name === "string" ? record.data.name : "tool",
        ok: record.data.ok === true,
        preview: typeof record.data.preview === "string" ? record.data.preview : "",
        ...(typeof image?.path === "string" && typeof image.mime === "string"
          ? { image: { path: image.path, mime: image.mime } }
          : {}),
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
