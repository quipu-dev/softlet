import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import type { AgentContext } from "@softlet/kernel";
import { createConversationPlanner, type ConversationMessage } from "./conversation.js";

type Prompt = Array<{ role: string; content: unknown }>;

/** A model that records what the planner actually sent and answers with text. */
function capturing(): { model: MockLanguageModelV3; prompts: Prompt[] } {
  const prompts: Prompt[] = [];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      prompts.push(options.prompt as Prompt);
      const chunks = [
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "接着写。" },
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

describe("a resumed turn", () => {
  it("does not add the prompt again; the notice is the last user turn", async () => {
    const { model, prompts } = capturing();
    // The host projected the log after closing the interrupted turn and appended
    // the runtime notice itself; the draft is already the last assistant turn.
    const history: ConversationMessage[] = [
      { role: "user", text: "写一段" },
      { role: "assistant", text: "第一句。" },
      { role: "user", text: "（运行时通知）接着写完" }
    ];
    const planner = createConversationPlanner({ model, system: "sys", history, resume: true });
    await planner.plan(context("写一段"));

    const sent = JSON.stringify(prompts[0] ?? []);
    // The original prompt is in the history exactly once, never re-sent as a
    // second user message in front of the continuation.
    expect(sent.split("写一段")).toHaveLength(2);
    expect((prompts[0] ?? []).map((message) => message.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(sent).toContain("接着写完");
  });
});
