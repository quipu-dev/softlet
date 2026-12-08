import { simulateReadableStream } from "ai";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import type { AgentContext } from "@softlet/kernel";
import {
  createConversationPlanner,
  omittedImageText,
  toModelMessages,
  type ConversationMessage,
  type ImageRef
} from "./conversation.js";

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

type Prompt = Array<{ role: string; content: unknown }>;

/** A model that records what the planner actually sent and answers with text. */
function capturing(): { model: MockLanguageModelV3; prompts: Prompt[] } {
  const prompts: Prompt[] = [];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      prompts.push(options.prompt as Prompt);
      const chunks = [
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "ok" },
        { type: "text-end", id: "t1" },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 }
          }
        }
      ] satisfies LanguageModelV3StreamPart[];
      return { stream: simulateReadableStream({ chunks }) };
    }
  });
  return { model, prompts };
}

function context(input: string): AgentContext {
  return { task: { id: "task-1", input }, availableTools: [], recentObservations: [] } as unknown as AgentContext;
}

/** The parts of the last user message, as the provider received them. */
function lastUserContent(prompt: Prompt): Array<Record<string, unknown>> {
  const user = [...prompt].reverse().find((message) => message.role === "user");
  return Array.isArray(user?.content) ? (user.content as Array<Record<string, unknown>>) : [];
}

describe("the turn's own pictures", () => {
  it("ride on the message the planner adds, not only on history", async () => {
    const { model, prompts } = capturing();
    const planner = createConversationPlanner({ model, system: "sys", history: [], promptImages: [ref], resolveImage });
    await planner.plan(context("看图"));
    expect(lastUserContent(prompts[0] ?? [])).toMatchObject([
      { type: "text", text: "看图" },
      { type: "file", mediaType: "image/webp" }
    ]);
  });

  it("send nothing extra when the prompt has no pictures", async () => {
    const { model, prompts } = capturing();
    const planner = createConversationPlanner({ model, system: "sys", history: [], promptImages: [], resolveImage });
    await planner.plan(context("嗨"));
    expect(lastUserContent(prompts[0] ?? []).map((part) => part.type)).toEqual(["text"]);
  });

  it("become placeholder text on a text-only route", async () => {
    const { model, prompts } = capturing();
    const planner = createConversationPlanner({
      model,
      system: "sys",
      history: [],
      promptImages: [ref],
      vision: false,
      resolveImage
    });
    await planner.plan(context("看图"));
    expect(lastUserContent(prompts[0] ?? [])).toMatchObject([
      { type: "text", text: "看图" },
      { type: "text", text: omittedImageText(ref) }
    ]);
  });

  it("leave no empty text part in front of a caption-less picture", async () => {
    const { model, prompts } = capturing();
    const planner = createConversationPlanner({ model, system: "sys", history: [], promptImages: [ref], resolveImage });
    await planner.plan(context(""));
    expect(lastUserContent(prompts[0] ?? [])).toMatchObject([{ type: "file", mediaType: "image/webp" }]);
  });
});
