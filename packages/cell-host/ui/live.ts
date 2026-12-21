/**
 * The live half of the transcript: one host event applied to the item list.
 *
 * Keeping it outside React makes the event order testable without a DOM. The
 * page must not invent a read boundary from the shape of the stream; only a
 * `steer` event, emitted by the host when a request carries the sentence,
 * places that sentence in the transcript.
 */
import type { Item } from "@softlet/shell";
import { placeContextRow } from "@softlet/shell";
import type { ChatEvent, HistoryDelta } from "./api.js";

export function applyChatEvent(items: Item[], event: ChatEvent, now = Date.now()): Item[] {
  if (event.type === "text") {
    const last = items.at(-1);
    if (last?.kind === "assistant") {
      // `time` is when the text last changed: once the turn ends it is the
      // moment the bubble was finished, and the host's record confirms it.
      return [...items.slice(0, -1), { ...last, text: last.text + event.text, time: now }];
    }
    return [...items, { kind: "assistant", text: event.text, time: now }];
  }
  if (event.type === "thinking") {
    const last = items.at(-1);
    if (last?.kind === "thinking") {
      return [...items.slice(0, -1), { ...last, text: last.text + event.text }];
    }
    return [...items, { kind: "thinking", text: event.text, time: now }];
  }
  if (event.type === "steer") {
    if (items.some((item) => item.kind === "user" && item.seq === event.seq)) return items;
    return [
      ...items,
      {
        kind: "user",
        seq: event.seq,
        text: event.text,
        steered: true,
        read: true,
        ...(event.images === undefined || event.images.length === 0 ? {} : { images: event.images }),
        ...(event.time === undefined ? {} : { time: event.time })
      }
    ];
  }
  if (event.type === "context") {
    // A block arrived while the turn runs: show it now, and let the next
    // history load replace this row with the logged one. A load belongs above
    // the prompt it was installed for; updates and events belong where they
    // happened.
    return placeContextRow(items, {
      kind: "context",
      block: event.block,
      label: event.label,
      mode: event.mode,
      ...(event.title === undefined ? {} : { title: event.title }),
      text: event.text,
      ...(event.change === undefined ? {} : { change: event.change }),
      time: now
    });
  }
  if (event.type === "usage") {
    const { type, ...usage } = event;
    return [...items, { kind: "usage", ...usage, time: now }];
  }
  if (event.type === "tool" && event.phase === "call") {
    return [
      ...items,
      {
        kind: "tool",
        phase: "call",
        name: event.name,
        arguments: event.arguments,
        ...(event.toolCallId === undefined ? {} : { toolCallId: event.toolCallId }),
        time: now
      }
    ];
  }
  if (event.type === "tool" && event.phase === "output") {
    return [
      ...items,
      {
        kind: "tool",
        phase: "output",
        name: event.name,
        text: event.text,
        ...(event.toolCallId === undefined ? {} : { toolCallId: event.toolCallId }),
        time: now
      }
    ];
  }
  if (event.type === "tool") {
    return [
      ...items,
      {
        kind: "tool",
        phase: "result",
        name: event.name,
        ok: event.ok,
        preview: event.preview,
        ...(event.toolCallId === undefined ? {} : { toolCallId: event.toolCallId }),
        ...(event.image === undefined ? {} : { image: event.image }),
        ...(event.sourcePath === undefined ? {} : { sourcePath: event.sourcePath }),
        time: now
      }
    ];
  }
  if (event.type === "error") {
    return [...items, { kind: "notice", text: `这一轮中止：${event.error}`, time: now }];
  }
  return items;
}

/**
 * Fold one host projection onto what the page already has: the head is taken
 * whole (a new prompt can move it), the body up to `prefix` is kept, and
 * everything after it is replaced. The host computes `prefix` at a turn
 * boundary the caller has already seen, so the kept part is the same list.
 */
export function mergeHistory(
  previous: Item[],
  previousHeadLength: number,
  delta: Pick<HistoryDelta, "head" | "prefix" | "items">
): Item[] {
  return [...delta.head, ...previous.slice(previousHeadLength).slice(0, delta.prefix), ...delta.items];
}
