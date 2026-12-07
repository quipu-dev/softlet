import { describe, expect, it } from "vitest";
import type { SessionRecord } from "@softlet/session";
import { historyItems } from "./history.js";

function record(type: string, data: Record<string, unknown>, seq: number, time = 1000 + seq): SessionRecord {
  return { type, seq, time, data };
}

describe("history projection", () => {
  it("concatenates streaming drafts until the message lands", () => {
    const items = historyItems([
      record("turn/user", { text: "写个 ping" }, 1),
      record("assistant/partial", { draftId: "r:0", text: "先看", thinking: "" }, 2),
      record("assistant/partial", { draftId: "r:0", text: "一下结构", thinking: "" }, 3),
      record("tool/call", { name: "read", arguments: { path: "agent.json" } }, 4),
      record("tool/result", { name: "read", ok: true, preview: "{}" }, 5)
    ]);

    expect(items.map((item) => item.kind)).toEqual(["user", "assistant", "tool", "tool"]);
    expect(items[1]).toMatchObject({ kind: "assistant", text: "先看一下结构", draft: true });
  });

  it("keeps thinking before the text it belongs to", () => {
    const items = historyItems([
      record("assistant/partial", { draftId: "r:0", text: "答案", thinking: "想一下" }, 1)
    ]);
    expect(items.map((item) => item.kind)).toEqual(["thinking", "assistant"]);
    expect(items[0]).toMatchObject({ text: "想一下", draft: true });
  });

  it("drops a draft once its message is written", () => {
    const items = historyItems([
      record("assistant/partial", { draftId: "r:0", text: "半截", thinking: "" }, 1),
      record("message/assistant", { text: "完整答案", draftId: "r:0" }, 2)
    ]);
    expect(items.map((item) => item.kind)).toEqual([]);
  });

  it("keeps a later draft when an earlier message finished", () => {
    const items = historyItems([
      record("assistant/partial", { draftId: "r:0", text: "旧", thinking: "" }, 1),
      record("message/assistant", { text: "旧答案", draftId: "r:0" }, 2),
      record("tool/call", { name: "write", arguments: { path: "a.ts" } }, 3),
      record("tool/result", { name: "write", ok: true, preview: "ok" }, 4),
      record("assistant/partial", { draftId: "r:1", text: "新", thinking: "" }, 5)
    ]);
    expect(items.map((item) => item.kind)).toEqual(["tool", "tool", "assistant"]);
    expect(items[2]).toMatchObject({ text: "新", draft: true });
  });

  it("survives a turn that stopped mid-stream", () => {
    const items = historyItems([
      record("turn/user", { text: "写五千行" }, 1),
      record("assistant/partial", { draftId: "r:0", text: "第一行\n第二", thinking: "" }, 2),
      record("message/notice", { text: "这一轮已停止：aborted" }, 3)
    ]);
    expect(items.map((item) => item.kind)).toEqual(["user", "assistant", "notice"]);
    expect(items[1]).toMatchObject({ text: "第一行\n第二" });
  });
});
