import { createDeepSeek } from "@ai-sdk/deepseek";
import { jsonSchema, streamText, tool, type LanguageModel, type ToolSet } from "ai";
import {
  createRandomIdGenerator,
  type Action,
  type AgentContext,
  type JsonObject,
  type Planner,
  type PlannerChunk,
  type TokenUsage,
  type ToolDescription
} from "@softlet/kernel";
import { SYSTEM_PROMPT, buildUserPrompt } from "./prompt.js";
import { currentRunSignal } from "./signal.js";
import type { ReasoningMode } from "./profile.js";

export type AiPlannerOptions = {
  model: LanguageModel;
  maxRetries?: number;
  /** Omitted or `auto` keeps the provider default. */
  reasoning?: ReasoningMode;
  temperature?: number;
  maxOutputTokens?: number;
  now?: () => string;
  nextId?: () => string;
  /** Overrides the default page-oriented system prompt. */
  system?: string;
  /** Overrides the default page-oriented user prompt. */
  buildPrompt?: (context: AgentContext) => string;
};

/**
 * Planner backed by native tool calling.
 *
 * The model speaks (streamed to the user through `onChunk`) and calls the
 * kernel's tools directly. One model turn becomes one kernel Action: a tool
 * call, a batch of tool calls, or a final answer made of the streamed text.
 * Execution, schema validation and policy stay in the kernel.
 */
export function createAiPlanner(options: AiPlannerOptions): Planner {
  const now = options.now ?? (() => new Date().toISOString());
  const ids = createRandomIdGenerator("action");
  const nextId = options.nextId ?? (() => ids.nextId());

  async function plan(
    context: AgentContext,
    onChunk?: (chunk: PlannerChunk) => void,
    onUsage?: (usage: TokenUsage) => void
  ): Promise<Action | Action[]> {
    const thinking = options.reasoning === "on"
      ? "enabled"
      : options.reasoning === "off" ? "disabled" : undefined;
    const result = streamText({
      model: options.model,
      system: options.system ?? SYSTEM_PROMPT,
      prompt: (options.buildPrompt ?? buildUserPrompt)(context),
      tools: toAiTools(context.availableTools),
      toolChoice: "auto",
      maxRetries: options.maxRetries ?? 2,
      abortSignal: currentRunSignal(),
      ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
      ...(options.maxOutputTokens === undefined ? {} : { maxOutputTokens: options.maxOutputTokens }),
      ...(thinking === undefined
        ? {}
        : { providerOptions: { deepseek: { thinking: { type: thinking } } } })
    });

    let text = "";
    let index = 0;
    let usage: TokenUsage | undefined;
    const calls: { toolName: string; input: JsonObject }[] = [];

    for await (const part of result.fullStream) {
      switch (part.type) {
        case "text-delta":
          text += part.text;
          onChunk?.({ type: "text", content: part.text, index: index++ });
          break;
        case "reasoning-delta":
          onChunk?.({ type: "thinking", content: part.text, index: index++ });
          break;
        case "tool-call":
          calls.push({ toolName: part.toolName, input: part.input as JsonObject });
          break;
        case "finish": {
          const total = part.totalUsage;
          usage = {
            inputTokens: total.inputTokens ?? 0,
            outputTokens: total.outputTokens ?? 0,
            totalTokens: total.totalTokens ?? 0
          };
          break;
        }
        case "error":
          throw part.error instanceof Error ? part.error : new Error(String(part.error));
        default:
          break;
      }
    }

    if (usage !== undefined) onUsage?.(usage);

    if (calls.length > 0) {
      return calls.map(
        (call): Action => ({
          id: nextId(),
          type: "tool_call",
          toolName: call.toolName,
          arguments: call.input,
          createdAt: now()
        })
      );
    }

    return {
      id: nextId(),
      type: "final_answer",
      content: text.trim() === "" ? "这次没有需要改动的地方。" : text,
      createdAt: now()
    };
  }

  return { plan };
}

function toAiTools(available: ToolDescription[]): ToolSet {
  const tools: ToolSet = {};
  for (const description of available) {
    tools[description.name] = tool({
      description: description.description,
      inputSchema: jsonSchema(description.inputSchema as never)
    });
  }
  return tools;
}

export type DeepSeekPlannerOptions = {
  apiKey: string;
  baseURL?: string;
  model: string;
  reasoning?: ReasoningMode;
  temperature?: number;
  maxOutputTokens?: number;
  system?: string;
  buildPrompt?: (context: AgentContext) => string;
};

/** Convenience factory so hosts do not import the provider package directly. */
export function createDeepSeekPlanner(options: DeepSeekPlannerOptions): Planner {
  const provider = createDeepSeek({
    apiKey: options.apiKey,
    ...(options.baseURL === undefined ? {} : { baseURL: options.baseURL })
  });

  return createAiPlanner({
    model: provider(options.model),
    ...(options.reasoning === undefined ? {} : { reasoning: options.reasoning }),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.maxOutputTokens === undefined ? {} : { maxOutputTokens: options.maxOutputTokens }),
    ...(options.system === undefined ? {} : { system: options.system }),
    ...(options.buildPrompt === undefined ? {} : { buildPrompt: options.buildPrompt })
  });
}
