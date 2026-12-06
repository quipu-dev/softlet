import { generateText, jsonSchema, tool, type LanguageModel } from "ai";
import { createDeepSeek } from "@ai-sdk/deepseek";
import {
  createRandomIdGenerator,
  type Action,
  type AgentContext,
  type JsonObject,
  type Planner,
  type PlannerChunk,
  type TokenUsage
} from "@softlet/kernel";
import { SYSTEM_PROMPT, buildUserPrompt } from "./prompt.js";

/** Wire format the model must fill through the `emit_action` tool. */
export const emittedActionSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind"],
  properties: {
    kind: { type: "string", enum: ["tool_call", "final_answer", "ask_user"] },
    toolName: { type: "string" },
    arguments: { type: "object", additionalProperties: true },
    content: { type: "string" },
    question: { type: "string" },
    reason: { type: "string" }
  }
} as const;

type EmittedAction = {
  kind: "tool_call" | "final_answer" | "ask_user";
  toolName?: string;
  arguments?: JsonObject;
  content?: string;
  question?: string;
  reason?: string;
};

export type AiPlannerOptions = {
  model: LanguageModel;
  temperature?: number;
  maxRetries?: number;
  now?: () => string;
  nextId?: () => string;
};

/**
 * Planner backed by AI SDK structured tool calls.
 *
 * One `generateText` call produces exactly one action. The kernel owns the loop;
 * the planner owns turning one model turn into one `Action`.
 */
export function createAiPlanner(options: AiPlannerOptions): Planner {
  const now = options.now ?? (() => new Date().toISOString());
  const ids = createRandomIdGenerator("action");
  const nextId = options.nextId ?? (() => ids.nextId());

  function toAction(emitted: EmittedAction): Action {
    switch (emitted.kind) {
      case "tool_call": {
        if (typeof emitted.toolName !== "string" || emitted.toolName === "") {
          throw new Error("planner: tool_call without toolName");
        }
        return {
          id: nextId(),
          type: "tool_call",
          toolName: emitted.toolName,
          arguments: (emitted.arguments ?? {}) as JsonObject,
          ...(emitted.reason === undefined ? {} : { reason: emitted.reason }),
          createdAt: now()
        };
      }
      case "ask_user":
        return {
          id: nextId(),
          type: "ask_user",
          question: emitted.question ?? "能再具体一点吗？",
          createdAt: now()
        };
      case "final_answer":
        return {
          id: nextId(),
          type: "final_answer",
          content: emitted.content ?? "",
          createdAt: now()
        };
      default:
        throw new Error(`planner: unknown action kind ${String((emitted as { kind?: unknown }).kind)}`);
    }
  }

  return {
    async plan(
      context: AgentContext,
      _onChunk?: (chunk: PlannerChunk) => void,
      onUsage?: (usage: TokenUsage) => void
    ): Promise<Action> {
      const result = await generateText({
        model: options.model,
        system: SYSTEM_PROMPT,
        prompt: buildUserPrompt(context),
        tools: {
          emit_action: tool({
            description: "输出这一步唯一的动作",
            inputSchema: jsonSchema(emittedActionSchema)
          })
        },
        toolChoice: { type: "tool", toolName: "emit_action" },
        temperature: options.temperature ?? 0.2,
        maxRetries: options.maxRetries ?? 2
      });

      if (onUsage !== undefined) {
        onUsage({
          inputTokens: result.usage.inputTokens ?? 0,
          outputTokens: result.usage.outputTokens ?? 0,
          totalTokens: result.usage.totalTokens ?? 0
        });
      }

      const call = result.toolCalls[0];
      if (call === undefined) {
        // The model ignored the forced tool: surface its text instead of looping.
        return {
          id: nextId(),
          type: "final_answer",
          content: result.text.trim() === "" ? "（模型没有返回动作）" : result.text,
          createdAt: now()
        };
      }

      return toAction(call.input as EmittedAction);
    }
  };
}

export type DeepSeekPlannerOptions = {
  apiKey: string;
  baseURL?: string;
  model: string;
  temperature?: number;
};

/** Convenience factory so hosts do not import the provider package directly. */
export function createDeepSeekPlanner(options: DeepSeekPlannerOptions): Planner {
  const provider = createDeepSeek({
    apiKey: options.apiKey,
    ...(options.baseURL === undefined ? {} : { baseURL: options.baseURL })
  });

  return createAiPlanner({
    model: provider(options.model),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature })
  });
}
