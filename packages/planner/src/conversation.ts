/**
 * Message-based planner: the model sees the conversation as messages, not as a
 * synthesized prompt string. Tool calls keep the provider id so results can be
 * paired, and assistant reasoning is carried back on the next request.
 */
import { createDeepSeek } from "@ai-sdk/deepseek";
import { jsonSchema, streamText, tool, type LanguageModel, type ModelMessage, type ToolSet } from "ai";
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
import { currentRunSignal } from "./signal.js";
import type { ReasoningMode } from "./profile.js";

export type ConversationToolCall = { id: string; name: string; arguments: JsonObject };

export type ConversationMessage =
  | { role: "user"; text: string }
  | { role: "assistant"; text?: string; reasoning?: string; toolCalls?: ConversationToolCall[]; model?: string }
  | { role: "tool"; toolCallId: string; name: string; text: string; isError?: boolean };

export type ConversationRecord =
  | { kind: "assistant"; text: string; reasoning?: string; toolCalls?: ConversationToolCall[] }
  | { kind: "tool"; toolCallId: string; name: string; text: string; isError?: boolean };

/** Provider-neutral history to the AI SDK's message list. */
export function toModelMessages(messages: readonly ConversationMessage[]): ModelMessage[] {
  const out: ModelMessage[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      out.push({ role: "user", content: message.text });
      continue;
    }
    if (message.role === "tool") {
      out.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: message.toolCallId,
            toolName: message.name,
            output: message.isError === true
              ? { type: "error-text", value: message.text }
              : { type: "text", value: message.text }
          }
        ]
      });
      continue;
    }

    const parts: Array<
      | { type: "reasoning"; text: string }
      | { type: "text"; text: string }
      | { type: "tool-call"; toolCallId: string; toolName: string; input: unknown }
    > = [];
    if (message.reasoning !== undefined && message.reasoning !== "") {
      parts.push({ type: "reasoning", text: message.reasoning });
    }
    if (message.text !== undefined && message.text !== "") parts.push({ type: "text", text: message.text });
    for (const call of message.toolCalls ?? []) {
      parts.push({ type: "tool-call", toolCallId: call.id, toolName: call.name, input: call.arguments });
    }
    if (parts.length === 0) continue;
    out.push({ role: "assistant", content: parts });
  }
  return out;
}

/** The model id a `LanguageModel` handle carries, when it carries one. */
function modelIdOf(model: LanguageModel): string | undefined {
  if (typeof model === "string") return model === "" ? undefined : model;
  const id = (model as { modelId?: unknown }).modelId;
  return typeof id === "string" && id !== "" ? id : undefined;
}

export type ConversationPlannerOptions = {
  model: LanguageModel;
  system: string;
  history: readonly ConversationMessage[];
  reasoning?: ReasoningMode;
  temperature?: number;
  maxOutputTokens?: number;
  maxRetries?: number;
  now?: () => string;
  nextId?: () => string;
  /** Called for every assistant/tool message so the host can persist it. */
  onRecord?: (record: ConversationRecord) => void;
};

/**
 * One planner instance per run: it owns the in-run message tail (assistant
 * steps and tool results) and seeds it from the durable history.
 */
export function createConversationPlanner(options: ConversationPlannerOptions): Planner {
  const now = options.now ?? (() => new Date().toISOString());
  const generator = createRandomIdGenerator("action");
  const ids = options.nextId ?? (() => generator.nextId());
  const messages: ModelMessage[] = toModelMessages(options.history);
  const pending = new Map<string, { toolCallId: string; name: string }>();
  const seenObservations = new Set<string>();
  let userAdded = false;

  function appendToolResults(context: AgentContext): void {
    for (const observation of context.recentObservations) {
      if (seenObservations.has(observation.id)) continue;
      seenObservations.add(observation.id);
      const call = pending.get(observation.actionId);
      if (call === undefined) continue;
      pending.delete(observation.actionId);
      const text = observation.success
        ? stringifyResult(observation.result)
        : observation.error ?? "tool failed";
      messages.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: call.toolCallId,
            toolName: call.name,
            output: observation.success
              ? { type: "text", value: text }
              : { type: "error-text", value: text }
          }
        ]
      });
      options.onRecord?.({ kind: "tool", toolCallId: call.toolCallId, name: call.name, text, isError: !observation.success });
    }
    // A result that never landed (policy stop, crash) still needs a message.
    for (const [actionId, call] of pending) {
      pending.delete(actionId);
      messages.push({
        role: "tool",
        content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: call.name, output: { type: "error-text", value: "no result recorded" } }]
      });
      options.onRecord?.({ kind: "tool", toolCallId: call.toolCallId, name: call.name, text: "no result recorded", isError: true });
    }
  }

  async function plan(
    context: AgentContext,
    onChunk?: (chunk: PlannerChunk) => void,
    onUsage?: (usage: TokenUsage) => void
  ): Promise<Action | Action[]> {
    if (!userAdded) {
      messages.push({ role: "user", content: context.task.input });
      userAdded = true;
    }
    appendToolResults(context);

    const thinking = options.reasoning === "on"
      ? "enabled"
      : options.reasoning === "off" ? "disabled" : undefined;
    const modelId = modelIdOf(options.model);

    let text = "";
    let reasoning = "";
    let index = 0;
    let usage: TokenUsage | undefined;
    const calls: { toolCallId: string; toolName: string; input: JsonObject }[] = [];
    // Retries are ours, not the SDK's: an attempt that dies still cost a
    // request, and the run has to account for it.
    const maxAttempts = Math.max(1, (options.maxRetries ?? 2) + 1);

    /** 4 characters per token, the same rough shape every estimator uses. */
    const estimate = (chars: number): number => Math.ceil(chars / 4);
    const estimatedUsage = (attempts: number): TokenUsage => {
      const inputTokens = estimate(JSON.stringify({ system: options.system, messages, tools: context.availableTools }).length);
      const outputTokens = estimate(text.length + reasoning.length);
      return {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        ...(modelId === undefined ? {} : { model: modelId }),
        metadata: { estimated: true, attempts }
      };
    };

    const streamOnce = async (): Promise<void> => {
      const result = streamText({
        model: options.model,
        system: options.system,
        messages,
        tools: toAiTools(context.availableTools),
        toolChoice: "auto",
        // Retried below, so the SDK must not retry behind our back: its
        // attempts would be billed without ever reaching this meter.
        maxRetries: 0,
        abortSignal: currentRunSignal(),
        ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
        ...(options.maxOutputTokens === undefined ? {} : { maxOutputTokens: options.maxOutputTokens }),
        ...(thinking === undefined ? {} : { providerOptions: { deepseek: { thinking: { type: thinking } } } })
      });

      for await (const part of result.fullStream) {
        switch (part.type) {
          case "text-delta":
            text += part.text;
            onChunk?.({ type: "text", content: part.text, index: index++ });
            break;
          case "reasoning-delta":
            reasoning += part.text;
            onChunk?.({ type: "thinking", content: part.text, index: index++ });
            break;
          case "tool-call":
            calls.push({ toolCallId: part.toolCallId, toolName: part.toolName, input: part.input as JsonObject });
            break;
          case "finish": {
            const total = part.totalUsage;
            const inputTokens = total.inputTokens ?? 0;
            const outputTokens = total.outputTokens ?? 0;
            const cacheReadTokens = total.inputTokenDetails?.cacheReadTokens;
            const cacheWriteTokens = total.inputTokenDetails?.cacheWriteTokens;
            const uncachedInputTokens = total.inputTokenDetails?.noCacheTokens;
            const reasoningTokens = total.outputTokenDetails?.reasoningTokens;
            usage = {
              inputTokens,
              outputTokens,
              totalTokens: total.totalTokens ?? inputTokens + outputTokens,
              ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
              ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
              ...(uncachedInputTokens === undefined ? {} : { uncachedInputTokens }),
              ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
              ...(modelId === undefined ? {} : { model: modelId })
            };
            break;
          }
          case "abort":
            throw Object.assign(new Error("aborted"), { name: "AbortError" });
          case "error":
            throw part.error instanceof Error ? part.error : new Error(String(part.error));
          default:
            break;
        }
      }
    };

    for (let attempt = 1; ; attempt += 1) {
      text = "";
      reasoning = "";
      index = 0;
      calls.length = 0;
      try {
        await streamOnce();
        break;
      } catch (error) {
        const aborted = error instanceof Error && error.name === "AbortError";
        // A retry is safe only before anything reached the reader or the meter.
        const retryable = !aborted && usage === undefined && index === 0 && calls.length === 0 && attempt < maxAttempts;
        if (retryable) {
          await new Promise((done) => setTimeout(done, 200 * attempt));
          continue;
        }
        // The provider billed the request even though no sample arrived.
        if (usage === undefined) onUsage?.(estimatedUsage(attempt));
        throw error;
      }
    }

    if (usage !== undefined) onUsage?.(usage);

    const parts: Array<
      | { type: "reasoning"; text: string }
      | { type: "text"; text: string }
      | { type: "tool-call"; toolCallId: string; toolName: string; input: unknown }
    > = [];
    if (reasoning !== "") parts.push({ type: "reasoning", text: reasoning });
    if (text !== "") parts.push({ type: "text", text });
    for (const call of calls) parts.push({ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: call.input });
    if (parts.length > 0) messages.push({ role: "assistant", content: parts });

    if (calls.length > 0) {
      const actions = calls.map((call): Action => {
        const actionId = ids();
        pending.set(actionId, { toolCallId: call.toolCallId, name: call.toolName });
        return {
          id: actionId,
          type: "tool_call",
          toolName: call.toolName,
          arguments: call.input,
          createdAt: now()
        };
      });
      options.onRecord?.({
        kind: "assistant",
        text,
        ...(reasoning === "" ? {} : { reasoning }),
        toolCalls: calls.map((call) => ({ id: call.toolCallId, name: call.toolName, arguments: call.input }))
      });
      return actions;
    }

    const content = text.trim() === "" ? "这次没有需要改动的地方。" : text;
    options.onRecord?.({ kind: "assistant", text: content, ...(reasoning === "" ? {} : { reasoning }) });
    return { id: ids(), type: "final_answer", content, createdAt: now() };
  }

  return { plan };
}

function stringifyResult(result: unknown): string {
  if (result === undefined) return "";
  if (typeof result === "string") return result;
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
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

export type DeepSeekConversationPlannerOptions = {
  apiKey: string;
  baseURL?: string;
  model: string;
  system: string;
  history: readonly ConversationMessage[];
  reasoning?: ReasoningMode;
  temperature?: number;
  maxOutputTokens?: number;
  onRecord?: (record: ConversationRecord) => void;
};

/** Convenience factory so the cell does not import the provider package. */
export function createDeepSeekConversationPlanner(options: DeepSeekConversationPlannerOptions): Planner {
  const provider = createDeepSeek({
    apiKey: options.apiKey,
    ...(options.baseURL === undefined ? {} : { baseURL: options.baseURL })
  });
  return createConversationPlanner({
    model: provider(options.model),
    system: options.system,
    history: options.history,
    ...(options.reasoning === undefined ? {} : { reasoning: options.reasoning }),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.maxOutputTokens === undefined ? {} : { maxOutputTokens: options.maxOutputTokens }),
    ...(options.onRecord === undefined ? {} : { onRecord: options.onRecord })
  });
}
