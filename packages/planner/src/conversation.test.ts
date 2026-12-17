import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { simulateReadableStream } from "ai";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import type { AgentContext } from "@softlet/kernel";
import {
  createConversationPlanner,
  createDeepSeekConversationPlanner,
  interjectionText,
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
      content: [
        {
          type: "tool-result",
          output: { type: "text", value: `图片\n${omittedImageText(ref)}` }
        }
      ]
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

describe("steering", () => {
  it("arrives as a marked user message after the prompt it interrupted", async () => {
    const { model, prompts } = capturing();
    let claims = 0;
    const planner = createConversationPlanner({
      model,
      system: "sys",
      history: [],
      inbox: () => (claims++ === 0 ? [{ text: "顺便把标题也改了" }] : [])
    });
    await planner.plan(context("改页脚"));
    const users = (prompts[0] ?? [])
      .filter((message) => message.role === "user")
      .map((message) =>
        Array.isArray(message.content)
          ? (message.content as Array<{ text?: string }>).map((part) => part.text ?? "").join("")
          : String(message.content)
      );
    expect(users).toEqual(["改页脚", interjectionText("顺便把标题也改了")]);
  });

  it("sends a block update as it stands, not wrapped as an interjection", async () => {
    const { model, prompts } = capturing();
    const block = '<softlet:update kind="project_instructions">\n新约定\n</softlet:update>';
    let claims = 0;
    const planner = createConversationPlanner({
      model,
      system: "sys",
      history: [],
      inbox: () => (claims++ === 0 ? [{ kind: "context", text: block }] : [])
    });
    await planner.plan(context("随便"));
    expect(lastUserContent(prompts[0] ?? [])).toEqual([{ type: "text", text: block }]);
  });

  it("is claimed for one request only", async () => {
    const { model, prompts } = capturing();
    let claims = 0;
    const planner = createConversationPlanner({
      model,
      system: "sys",
      history: [],
      inbox: () => (claims++ === 0 ? [{ text: "改标题" }] : [])
    });
    await planner.plan(context("第一"));
    await planner.plan(context("第一"));
    const second = prompts[1] ?? [];
    expect(second.filter((message) => message.role === "user")).toHaveLength(2);
    expect(second.at(-1)).toEqual({ role: "assistant", content: [{ type: "text", text: "ok" }] });
  });
});

describe("provider session header", () => {
  it("sends the conversation id only when a header is configured", async () => {
    const received: Array<Record<string, string | string[] | undefined>> = [];
    const server = createServer((request, response) => {
      received.push(request.headers);
      request.on("end", () => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(
          [
            'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}\n\n',
            'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\n',
            "data: [DONE]\n\n"
          ].join("")
        );
      });
      request.resume();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const baseURL = `http://127.0.0.1:${port}/v1`;
      const options = { apiKey: "test", baseURL, model: "deepseek-v4.1-flash", system: "sys", history: [] };

      await createDeepSeekConversationPlanner({
        ...options,
        sessionHeader: "x-opencode-session",
        sessionId: "session-123"
      }).plan(context("hi"));
      expect(received[0]?.["x-opencode-session"]).toBe("session-123");

      await createDeepSeekConversationPlanner(options).plan(context("hi"));
      expect(received[1]?.["x-opencode-session"]).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
