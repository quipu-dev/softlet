import { describe, expect, it } from "vitest";
import type { SessionRecord } from "@softlet/session";
import { projectConversation } from "./conversation.js";

let seq = 0;
function record(type: string, data: Record<string, unknown>): SessionRecord {
  seq += 1;
  return { type, seq, time: seq, data };
}

describe("projectConversation", () => {
  it("projects message records with reasoning and tool pairing", () => {
    const messages = projectConversation([
      record("message/user", { text: "加一个按钮" }),
      record("message/assistant", {
        text: "先看看文件",
        reasoning: "需要读 index.html",
        toolCalls: [{ id: "call_1", name: "read", arguments: { path: "index.html" } }]
      }),
      record("message/tool", { toolCallId: "call_1", name: "read", text: "<h1>hi</h1>" }),
      record("message/assistant", { text: "加好了", reasoning: "改 h1" }),
      record("message/notice", { text: "未生效：syntax" })
    ]);

    expect(messages[0]).toEqual({ role: "user", text: "加一个按钮" });
    const firstAssistant = messages[1];
    expect(firstAssistant).toMatchObject({ role: "assistant", reasoning: "需要读 index.html" });
    if (firstAssistant?.role !== "assistant") throw new Error("expected assistant");
    expect(firstAssistant.toolCalls?.[0]?.id).toBe("call_1");
    expect(messages[2]).toEqual({ role: "tool", toolCallId: "call_1", name: "read", text: "<h1>hi</h1>" });
    expect(messages[3]).toEqual({ role: "assistant", text: "加好了", reasoning: "改 h1" });
    expect(messages[4]).toEqual({ role: "user", text: "（运行时通知）未生效：syntax" });
  });

  it("drops tool calls whose result never landed", () => {
    const messages = projectConversation([
      record("message/user", { text: "改" }),
      record("message/assistant", {
        text: "",
        toolCalls: [
          { id: "call_1", name: "edit", arguments: {} },
          { id: "call_2", name: "read", arguments: {} }
        ]
      }),
      record("message/tool", { toolCallId: "call_1", name: "edit", text: "ok" })
    ]);

    const assistant = messages[1];
    expect(assistant?.role).toBe("assistant");
    if (assistant?.role !== "assistant") throw new Error("expected assistant");
    expect(assistant.toolCalls?.map((call) => call.id)).toEqual(["call_1"]);
  });

  it("drops reasoning produced by another model", () => {
    let dropped = 0;
    const messages = projectConversation(
      [
        record("message/user", { text: "改" }),
        record("message/assistant", { text: "好了", reasoning: "旧模型的思考", model: "model-a", toolCalls: [] })
      ],
      { model: "model-b", onDropReasoning: (count) => (dropped = count) }
    );
    expect(dropped).toBe(1);
    expect(messages[1]).toEqual({ role: "assistant", text: "好了", model: "model-a" });
  });

  it("keeps reasoning for the same model", () => {
    const messages = projectConversation(
      [record("message/assistant", { text: "好了", reasoning: "同模型", model: "model-a" })],
      { model: "model-a" }
    );
    expect(messages[0]).toMatchObject({ role: "assistant", reasoning: "同模型" });
  });

  it("falls back to turn records for old sessions", () => {
    const messages = projectConversation([
      record("turn/user", { text: "第一轮" }),
      record("tool/call", { name: "read", arguments: {} }),
      record("tool/result", { name: "read", ok: true, preview: "..." }),
      record("turn/assistant", { text: "好了" }),
      record("transaction/reject", { error: "syntax" })
    ]);
    expect(messages).toEqual([
      { role: "user", text: "第一轮" },
      { role: "assistant", text: "好了" },
      { role: "user", text: "（运行时通知）上一轮改动未生效：syntax" }
    ]);
  });
});
