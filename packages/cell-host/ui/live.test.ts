import { describe, expect, it } from "vitest";
import type { Item } from "@softlet/shell";
import { groupTurns } from "../../shell/src/transcript.js";
import { applyChatEvent } from "./live.js";

describe("live chat events", () => {
  it("places an interjection at the request boundary, not inside the old request", () => {
    let items: Item[] = [{ kind: "user", text: "开始", time: 1 }];
    items = applyChatEvent(items, { type: "thinking", text: "旧请求的思考" }, 2);
    // A request carries the sentence only now: the event is the boundary.
    items = applyChatEvent(
      items,
      { type: "steer", seq: 5, text: "顺便改标题", time: 3 },
      4
    );
    items = applyChatEvent(items, { type: "thinking", text: "新请求的思考" }, 5);
    const [turn] = groupTurns(items, true);
    expect(
      turn?.pieces.map((piece) => (piece.kind === "row" ? `row:${piece.row.kind}` : piece.kind))
    ).toEqual(["row:thinking", "said", "row:thinking"]);
  });

  it("does not turn a delivered sentence into a boundary on a thought", () => {
    const pending: Item = {
      kind: "user",
      seq: 7,
      text: "还没被请求带走",
      steered: true,
      read: false,
      time: 2
    };
    const items: Item[] = [{ kind: "user", text: "开始", time: 1 }, pending];
    const next = applyChatEvent(items, { type: "thinking", text: "仍然来自旧请求" }, 3);
    expect(next.find((item) => item.kind === "user" && item.seq === 7)).toMatchObject({ read: false });
    expect(groupTurns(next, true)[0]?.unread).toEqual([
      { text: "还没被请求带走", time: 2 }
    ]);
  });

  it("shows a carried sentence once even if the event repeats", () => {
    let items: Item[] = [{ kind: "user", text: "开始", time: 1 }];
    items = applyChatEvent(items, { type: "steer", seq: 9, text: "只出现一次", time: 2 }, 3);
    items = applyChatEvent(items, { type: "steer", seq: 9, text: "只出现一次", time: 2 }, 4);
    expect(items.filter((item) => item.kind === "user" && item.seq === 9)).toHaveLength(1);
  });
});
