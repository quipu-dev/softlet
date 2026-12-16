import { describe, expect, it } from "vitest";
import type { SessionRecord } from "@softlet/session";
import { projectConversation, trailingDraft } from "./conversation.js";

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

  it("projects a context block verbatim, tags and all", () => {
    const block = `<softlet:project_instructions>\n以下是本会话的最新一份；与更早的同名内容冲突时，以此为准。\n房子规矩\n</softlet:project_instructions>`;
    const messages = projectConversation([
      record("message/context", { block: "project_instructions", text: block }),
      record("message/user", { text: "加一个按钮" })
    ]);
    expect(messages).toEqual([
      { role: "user", text: block },
      { role: "user", text: "加一个按钮" }
    ]);
  });

  it("wraps a steering message in the block the prompt names", () => {
    const messages = projectConversation([
      record("message/user", { text: "改页脚" }),
      record("message/user", { text: "顺便把标题也改了", steer: true, turnId: "turn-1" })
    ]);
    expect(messages[0]).toEqual({ role: "user", text: "改页脚" });
    expect(messages[1]).toEqual({
      role: "user",
      text: "<softlet:interjection>\n顺便把标题也改了\n</softlet:interjection>"
    });
  });

  it("puts a carried sentence where the request took it, not where it was written", () => {
    // The reader typed while the tool was running: the log keeps the writing
    // moment, the request carried it after the results. The model must read the
    // past it actually had, in the order it actually had it.
    const typed = record("message/user", { text: "顺便把标题也改了", steer: true, turnId: "turn-1" });
    const messages = projectConversation([
      record("message/user", { text: "改页脚" }),
      record("message/assistant", { text: "先看文件", toolCalls: [{ id: "call_1", name: "read", arguments: {} }] }),
      typed,
      record("message/tool", { toolCallId: "call_1", name: "read", text: "旧页脚" }),
      record("turn/request", { turnId: "turn-1", seqs: [typed.seq] }),
      record("message/assistant", { text: "改好了" })
    ]);
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "tool", "user", "assistant"]);
    expect(messages[3]).toEqual({
      role: "user",
      text: "<softlet:interjection>\n顺便把标题也改了\n</softlet:interjection>"
    });
  });

  it("leaves a sentence no request carried where it was written", () => {
    const typed = record("message/user", { text: "简单一点", steer: true, turnId: "turn-1" });
    const messages = projectConversation([
      record("message/user", { text: "第一条 adr 是什么？" }),
      typed,
      record("turn/request", { turnId: "turn-1", seqs: [] }),
      record("message/assistant", { text: "第一条是 ADR-5YTW36PZ…" })
    ]);
    expect(messages.map((message) => message.role)).toEqual(["user", "user", "assistant"]);
    expect(messages[1]?.text).toContain("简单一点");
  });

  it("drops a context block with no text", () => {
    expect(projectConversation([record("message/context", { block: "cell_identity", text: "" })])).toEqual([]);
  });

  it("keeps a tool call whose result never landed, marked unknown", () => {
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
    expect(assistant.toolCalls?.map((call) => call.id)).toEqual(["call_1", "call_2"]);
    // The interrupted call stays visible: it may have taken effect already.
    expect(messages[3]).toMatchObject({ role: "tool", toolCallId: "call_2", isError: true });
    expect(String((messages[3] as { text?: string }).text)).toContain("没有结果");
  });

  it("sends a half-written answer as the model's last message", () => {
    const messages = projectConversation([
      record("turn/start", { turnId: "t1", text: "写一段" }),
      record("message/user", { text: "写一段" }),
      record("assistant/partial", { text: "第一句。" }),
      record("assistant/partial", { text: "第二句" })
    ]);
    expect(messages).toEqual([
      { role: "user", text: "写一段" },
      { role: "assistant", text: "第一句。第二句" }
    ]);
  });

  it("drops the draft of a turn that finished or was abandoned", () => {
    const finished = projectConversation([
      record("message/user", { text: "写" }),
      record("assistant/partial", { text: "半截" }),
      record("turn/end", { turnId: "t1", status: "done" })
    ]);
    expect(finished.map((message) => message.role)).toEqual(["user"]);

    // A new turn means the reader moved on: the old draft is not carried over.
    const abandoned = projectConversation([
      record("message/user", { text: "写" }),
      record("assistant/partial", { text: "半截" }),
      record("turn/start", { turnId: "t2", text: "算了" }),
      record("message/user", { text: "算了" })
    ]);
    expect(abandoned).toEqual([
      { role: "user", text: "写" },
      { role: "user", text: "算了" }
    ]);
  });

  it("keeps the draft of a stopped turn until the next message", () => {
    const messages = projectConversation([
      record("message/user", { text: "写" }),
      record("assistant/partial", { text: "半截" }),
      record("turn/end", { turnId: "t1", status: "interrupted", reason: "user" })
    ]);
    expect(messages).toEqual([
      { role: "user", text: "写" },
      { role: "assistant", text: "半截" }
    ]);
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

  it("reports the trailing draft the resume will continue", () => {
    expect(
      trailingDraft([
        record("turn/start", { turnId: "t1", text: "写" }),
        record("assistant/partial", { text: "第一句。" }),
        record("assistant/partial", { text: "第二句" })
      ])
    ).toBe("第一句。第二句");

    // A completed message owns its draft; the log does not end on half text.
    expect(
      trailingDraft([
        record("assistant/partial", { text: "半截" }),
        record("message/assistant", { text: "完整答案" })
      ])
    ).toBe("");

    // An interrupted turn keeps its draft; a new turn abandons it.
    expect(
      trailingDraft([
        record("assistant/partial", { text: "半截" }),
        record("turn/end", { turnId: "t1", status: "interrupted", reason: "crash" })
      ])
    ).toBe("半截");
    expect(
      trailingDraft([
        record("assistant/partial", { text: "半截" }),
        record("turn/start", { turnId: "t2", text: "算了" })
      ])
    ).toBe("");
  });

  it("keeps a silent notice out of the model context", () => {
    // A reload handoff writes a notice for the reader; the model continues at
    // the tool boundary with no extra user turn.
    const messages = projectConversation([
      record("message/user", { text: "改标题" }),
      record("message/assistant", {
        text: "",
        toolCalls: [{ id: "call_apply", name: "apply", arguments: {} }]
      }),
      record("message/tool", { toolCallId: "call_apply", name: "apply", text: '{"reloaded":true}' }),
      record("message/notice", { text: "上一轮因代码热替换而中断", silent: true }),
      record("message/assistant", { text: "改好了" })
    ]);
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(JSON.stringify(messages)).not.toContain("代码热替换");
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
