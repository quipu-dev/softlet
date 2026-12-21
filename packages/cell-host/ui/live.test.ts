import { describe, expect, it } from "vitest";
import type { Item } from "@softlet/shell";
import { groupTurns } from "../../shell/src/transcript.js";
import { applyChatEvent, mergeHistory } from "./live.js";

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

  it("merges a delta onto the prefix the page already has, keeping the head whole", () => {
    const prompt: Item = { kind: "context", block: "system_prompt", label: "系统提示词", text: "元规则", mode: "load" };
    const user: Item = { kind: "user", text: "改页脚", time: 1 };
    const answer: Item = { kind: "assistant", text: "改好了", time: 2 };
    // A page holding [prompt, user] that then gets the tail of the next turn.
    const next = mergeHistory([prompt, user], 1, { head: [prompt], prefix: 1, items: [answer] });
    expect(next).toEqual([prompt, user, answer]);
  });

  it("replaces everything after the prefix, so live rows that drifted are gone", () => {
    const prompt: Item = { kind: "context", block: "system_prompt", label: "系统提示词", text: "元规则", mode: "load" };
    const user: Item = { kind: "user", text: "跑一下", time: 1 };
    // The page applied a live output row the projection does not keep.
    const live: Item[] = [prompt, user, { kind: "tool", phase: "output", name: "shell", text: "tick", time: 2 }];
    const projected: Item[] = [
      { kind: "tool", phase: "call", name: "shell", arguments: {}, time: 2 },
      { kind: "tool", phase: "result", name: "shell", ok: true, preview: "tick", time: 3 }
    ];
    const next = mergeHistory(live, 1, { head: [prompt], prefix: 1, items: projected });
    expect(next).toEqual([prompt, user, ...projected]);
  });

  it("takes the head whole, so a new prompt snapshot never shifts the prefix", () => {
    const oldPrompt: Item = { kind: "context", block: "system_prompt", label: "系统提示词", text: "旧", mode: "load" };
    const newPrompt: Item = { kind: "context", block: "system_prompt", label: "系统提示词", text: "新", mode: "load" };
    const user: Item = { kind: "user", text: "嗨", time: 1 };
    const next = mergeHistory([oldPrompt, user], 1, { head: [newPrompt], prefix: 1, items: [] });
    expect(next).toEqual([newPrompt, user]);
  });
});
