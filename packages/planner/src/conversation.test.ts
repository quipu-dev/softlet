import { describe, expect, it } from "vitest";
import { omittedImageText, toModelMessages, type ConversationMessage, type ImageRef } from "./conversation.js";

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

const ref: ImageRef = { id: "sha256:" + "a".repeat(64), mediaType: "image/webp", bytes: 4, width: 2, height: 1 };
const bytes = new Uint8Array([1, 2, 3, 4]);
const resolveImage = (): { data: Uint8Array; mediaType: string } => ({ data: bytes, mediaType: "image/webp" });

describe("images in the request", () => {
  it("leaves a text-only message exactly as it was", () => {
    expect(toModelMessages([{ role: "user", text: "hi" }], { resolveImage })).toEqual([
      { role: "user", content: "hi" }
    ]);
  });

  it("turns a user picture into a file part", () => {
    const [message] = toModelMessages([{ role: "user", text: "看图", images: [ref] }], { resolveImage });
    expect(message).toEqual({
      role: "user",
      content: [
        { type: "text", text: "看图" },
        { type: "file", mediaType: "image/webp", data: { type: "data", data: new Uint8Array(bytes) } }
      ]
    });
  });

  it("attaches a tool result picture next to its text", () => {
    const [message] = toModelMessages(
      [{ role: "tool", toolCallId: "c", name: "read", text: "图片", image: ref }],
      { resolveImage }
    );
    expect(message).toMatchObject({
      role: "tool",
      content: [
        {
          type: "tool-result",
          output: {
            type: "content",
            value: [
              { type: "text", text: "图片" },
              { type: "file", mediaType: "image/webp", data: { type: "data", data: new Uint8Array(bytes) } }
            ]
          }
        }
      ]
    });
  });

  it("falls back to stable text on a text-only route", () => {
    const [message] = toModelMessages([{ role: "tool", toolCallId: "c", name: "read", text: "图片", image: ref }], {
      vision: false,
      resolveImage
    });
    expect(message).toMatchObject({
      content: [{ type: "tool-result", output: { type: "text", value: "图片" } }]
    });
    expect(omittedImageText(ref)).toContain("图片已省略");
  });

  it("falls back when the bytes are gone", () => {
    const [message] = toModelMessages([{ role: "user", text: "看图", images: [ref] }], {
      resolveImage: () => undefined
    });
    expect(message).toMatchObject({
      content: [{ type: "text", text: "看图" }, { type: "text", text: omittedImageText(ref) }]
    });
  });
});
