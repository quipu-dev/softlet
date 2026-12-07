import { describe, expect, it } from "vitest";
import { toModelMessages, type ConversationMessage } from "./conversation.js";

describe("toModelMessages", () => {
  it("keeps reasoning, text and tool calls in order", () => {
    const history: ConversationMessage[] = [
      { role: "user", text: "改标题" },
      {
        role: "assistant",
        text: "先读",
        reasoning: "看看结构",
        toolCalls: [{ id: "call_1", name: "read", arguments: { path: "index.html" } }]
      },
      { role: "tool", toolCallId: "call_1", name: "read", text: "<h1>x</h1>" },
      { role: "assistant", text: "改好了" }
    ];

    expect(toModelMessages(history)).toEqual([
      { role: "user", content: "改标题" },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "看看结构" },
          { type: "text", text: "先读" },
          { type: "tool-call", toolCallId: "call_1", toolName: "read", input: { path: "index.html" } }
        ]
      },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "call_1", toolName: "read", output: { type: "text", value: "<h1>x</h1>" } }]
      },
      { role: "assistant", content: [{ type: "text", text: "改好了" }] }
    ]);
  });

  it("marks failed tool results as errors", () => {
    const messages = toModelMessages([{ role: "tool", toolCallId: "c", name: "edit", text: "not_found", isError: true }]);
    expect(messages[0]).toMatchObject({
      role: "tool",
      content: [{ type: "tool-result", output: { type: "error-text", value: "not_found" } }]
    });
  });
});
