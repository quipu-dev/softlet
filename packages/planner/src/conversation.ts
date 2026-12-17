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
import type { ReasoningEffort, ReasoningMode } from "./profile.js";

export type ConversationToolCall = { id: string; name: string; arguments: JsonObject };

/**
 * A durable picture in the host's attachment store.
 *
 * The bytes live outside the transcript; the message keeps the reference. An
 * immutable reference is what lets a request be reconstructed identically
 * across turns, which is also what keeps the provider's prefix cache alive.
 */
export type ImageRef = {
  /** Content address, `sha256:<hex>`. */
  id: string;
  mediaType: string;
  bytes: number;
  width: number;
  height: number;
  /** Display name only; never a path. */
  name?: string;
};

/** Bytes for one reference, resolved by the host at request time. */
export type ImageBytes = { data: Uint8Array; mediaType: string };

export type ImageResolver = (ref: ImageRef) => ImageBytes | undefined;

export type MessageOptions = {
  /** A route that cannot take images receives stable placeholder text. */
  vision?: boolean;
  resolveImage?: ImageResolver;
};

/** One user turn: the exact string when text-only, parts when it carries pictures. */
function userMessage(
  text: string,
  images: readonly ImageRef[] | undefined,
  options: MessageOptions
): ModelMessage {
  // Text-only turns keep the exact string shape they always had: changing it
  // would change the request prefix for every existing session.
  if (images === undefined || images.length === 0) return { role: "user", content: text };
  const parts: Array<{ type: "text"; text: string } | RequestFilePart> = [];
  // A picture pasted without a caption has no empty text part in front of it.
  if (text !== "") parts.push({ type: "text", text });
  for (const ref of images) parts.push(filePart(ref, options) ?? { type: "text", text: omittedImageText(ref) });
  return { role: "user", content: parts };
}

export type ConversationMessage =
  | { role: "user"; text: string; images?: ImageRef[] }
  | { role: "assistant"; text?: string; reasoning?: string; toolCalls?: ConversationToolCall[]; model?: string }
  | { role: "tool"; toolCallId: string; name: string; text: string; image?: ImageRef; isError?: boolean };

export type ConversationRecord =
  | { kind: "assistant"; text: string; reasoning?: string; toolCalls?: ConversationToolCall[] }
  | { kind: "tool"; toolCallId: string; name: string; text: string; image?: ImageRef; isError?: boolean };

/** Stable wording for a picture the current route does not receive. */
export function omittedImageText(ref: ImageRef): string {
  return `[图片已省略：当前模型不接收图片（${ref.mediaType}，${ref.width}×${ref.height}）]`;
}

/**
 * A message the reader typed while the turn was running.
 *
 * It is a user message, and the model must read it as one — but it arrives in
 * the middle of a turn, not at its start, so it carries a named block the
 * system prompt's reading rule names (ADR-77ZHF4WP). Both the live path (the
 * planner appends it before a request) and the replay path (the projection
 * wraps the logged record) use this one shape.
 */
export function interjectionText(text: string): string {
  return `<softlet:interjection>\n${text}\n</softlet:interjection>`;
}

type RequestFilePart = { type: "file"; mediaType: string; data: { type: "data"; data: Uint8Array<ArrayBuffer> } };

function filePart(ref: ImageRef, options: MessageOptions): RequestFilePart | undefined {
  if (options.vision === false) return undefined;
  const bytes = options.resolveImage?.(ref);
  if (bytes === undefined) return undefined;
  // Copy into a plain ArrayBuffer-backed view: the SDK's FileData does not
  // accept a view over a Node Buffer's pooled storage.
  return { type: "file", mediaType: bytes.mediaType, data: { type: "data", data: new Uint8Array(bytes.data) } };
}

/** Provider-neutral history to the AI SDK's message list. */
export function toModelMessages(
  messages: readonly ConversationMessage[],
  options: MessageOptions = {}
): ModelMessage[] {
  const out: ModelMessage[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      out.push(userMessage(message.text, message.images, options));
      continue;
    }
    if (message.role === "tool") {
      // Error results carry no images; keep them on the old shape.
      const file = message.isError === true || message.image === undefined ? undefined : filePart(message.image, options);
      if (file === undefined) {
        const omitted =
          message.isError !== true && message.image !== undefined ? `\n${omittedImageText(message.image)}` : "";
        out.push({
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: message.toolCallId,
              toolName: message.name,
              output: message.isError === true
                ? { type: "error-text", value: message.text }
                : { type: "text", value: `${message.text}${omitted}` }
            }
          ]
        });
        continue;
      }
      out.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: message.toolCallId,
            toolName: message.name,
            output: {
              type: "content",
              value: [{ type: "text" as const, text: message.text }, file]
            }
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
  reasoningEffort?: ReasoningEffort;
  temperature?: number;
  maxOutputTokens?: number;
  maxRetries?: number;
  now?: () => string;
  nextId?: () => string;
  /** Called for every assistant/tool message so the host can persist it. */
  onRecord?: (record: ConversationRecord) => void;
  /** A route that cannot take images receives stable placeholder text. */
  vision?: boolean;
  /** Host-provided bytes for one durable image reference. */
  resolveImage?: ImageResolver;
  /**
   * Pictures the reader attached to *this* prompt. They are not in `history`
   * yet — the host projects the log before it appends the turn — so the planner
   * puts them on the user message it adds itself.
   */
  promptImages?: ImageRef[];
  /**
   * Continue an interrupted turn. The log already ends with the prompt and the
   * half-written answer, so the planner must not add another user message; the
   * host appends the runtime notice to the history itself.
   */
  resume?: boolean;
  /**
   * Messages delivered while the run is in flight (a reader typing mid-turn),
   * read once before every request. Empty or absent means nothing was said.
   */
  inbox?: () => Array<{ kind?: "steer" | "context" | "event"; text: string; images?: ImageRef[] }>;
};

/** The image a tool result points at, when it points at one. */
export function imageRefOf(result: unknown): ImageRef | undefined {
  if (result === null || typeof result !== "object" || Array.isArray(result)) return undefined;
  const record = result as { kind?: unknown; attachment?: unknown };
  if (record.kind !== "image") return undefined;
  return asImageRef(record.attachment);
}

function asImageRef(value: unknown): ImageRef | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== "string" ||
    typeof record.mediaType !== "string" ||
    typeof record.bytes !== "number" ||
    typeof record.width !== "number" ||
    typeof record.height !== "number"
  ) {
    return undefined;
  }
  return {
    id: record.id,
    mediaType: record.mediaType,
    bytes: record.bytes,
    width: record.width,
    height: record.height,
    ...(typeof record.name === "string" ? { name: record.name } : {})
  };
}

/**
 * One planner instance per run: it owns the in-run message tail (assistant
 * steps and tool results) and seeds it from the durable history.
 */
export function createConversationPlanner(options: ConversationPlannerOptions): Planner {
  const now = options.now ?? (() => new Date().toISOString());
  const generator = createRandomIdGenerator("action");
  const ids = options.nextId ?? (() => generator.nextId());
  const messages: ModelMessage[] = toModelMessages(options.history, {
    ...(options.vision === undefined ? {} : { vision: options.vision }),
    ...(options.resolveImage === undefined ? {} : { resolveImage: options.resolveImage })
  });
  /** Set once the route has refused an image; the retry sends placeholders. */
  let noImages = false;
  const pending = new Map<string, { toolCallId: string; name: string }>();
  const seenObservations = new Set<string>();
  // A resumed turn's history already ends with the prompt it continues.
  let userAdded = options.resume === true;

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
      const image = observation.success ? imageRefOf(observation.result) : undefined;
      const file = image === undefined ? undefined : filePart(image, options);
      const omitted = image !== undefined && file === undefined ? `\n${omittedImageText(image)}` : "";
      messages.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: call.toolCallId,
            toolName: call.name,
            output: !observation.success
              ? { type: "error-text", value: text }
              : file === undefined
                ? { type: "text", value: `${text}${omitted}` }
                : { type: "content", value: [{ type: "text", text }, file] }
          }
        ]
      });
      options.onRecord?.({
        kind: "tool",
        toolCallId: call.toolCallId,
        name: call.name,
        text,
        ...(image === undefined ? {} : { image }),
        isError: !observation.success
      });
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
      messages.push(userMessage(context.task.input, options.promptImages, options));
      userAdded = true;
    }
    appendToolResults(context);
    // Steering and block updates are claimed here, after the tool results they
    // follow in the log and before the request that will carry them. Claiming
    // once is what keeps a retried request from sending the same thing twice.
    // Only something a person said gets the interjection wrapper: a block
    // already carries its own tags, and nesting them would say the reader wrote
    // it.
    for (const message of options.inbox?.() ?? []) {
      // Only a person's words get the wrapper; a block or an event already
      // carries its own tags.
      const spoken = message.kind === undefined || message.kind === "steer";
      messages.push(userMessage(spoken ? interjectionText(message.text) : message.text, message.images, options));
    }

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
      // Image bytes are not text: stringify them as empty and price each part
      // on the provider's per-image ceiling instead.
      const prompt = JSON.stringify(
        { system: options.system, messages, tools: context.availableTools },
        (_key, value) => (value instanceof Uint8Array ? "" : value)
      );
      const inputTokens = estimate(prompt.length) + 1024 * imageParts(messages);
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
        messages: noImages ? withoutImages(messages) : messages,
        tools: toAiTools(context.availableTools),
        toolChoice: "auto",
        // Retried below, so the SDK must not retry behind our back: its
        // attempts would be billed without ever reaching this meter.
        maxRetries: 0,
        abortSignal: currentRunSignal(),
        ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
        ...(options.maxOutputTokens === undefined ? {} : { maxOutputTokens: options.maxOutputTokens }),
        ...(thinking === undefined && options.reasoningEffort === undefined
          ? {}
          : {
              providerOptions: {
                deepseek: {
                  ...(thinking === undefined ? {} : { thinking: { type: thinking } }),
                  ...(options.reasoningEffort === undefined || thinking === "disabled"
                    ? {}
                    : { reasoningEffort: options.reasoningEffort })
                }
              }
            })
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
      usage = undefined;
      try {
        await streamOnce();
        break;
      } catch (error) {
        const aborted = error instanceof Error && error.name === "AbortError";
        // The route may refuse images outright (a text-only model behind the
        // same profile). Drop them once and tell the reader; the transcript
        // keeps its references either way. Retrying after content or a tool
        // call was already emitted would duplicate what the reader saw.
        if (
          !aborted &&
          !noImages &&
          index === 0 &&
          calls.length === 0 &&
          usage === undefined &&
          looksLikeImageRejection(error)
        ) {
          noImages = true;
          continue;
        }
        // A retry is safe only before anything reached the reader or the meter.
        const retryable = !aborted && usage === undefined && index === 0 && calls.length === 0 && attempt < maxAttempts;
        if (retryable) {
          // The failed attempt still sent a request; account for it before
          // starting another one, or a retry-then-success hides the cost.
          onUsage?.(estimatedUsage(attempt));
          await new Promise((done) => setTimeout(done, 200 * attempt));
          continue;
        }
        // The provider billed the request even though no sample arrived.
        if (usage === undefined) onUsage?.(estimatedUsage(attempt));
        else onUsage?.(usage);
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

const IMAGE_OMITTED_FALLBACK = "[图片已省略：当前模型不接收图片]";

/** Replace every image part with text, for a retry on a text-only route. */
function withoutImages(messages: readonly ModelMessage[]): ModelMessage[] {
  return messages.map((message) => {
    if (typeof message.content === "string") return message;
    let changed = false;
    const content = (message.content as Array<Record<string, unknown>>).map((part) => {
      if (part.type === "file" && typeof part.mediaType === "string" && part.mediaType.startsWith("image/")) {
        changed = true;
        return { type: "text", text: IMAGE_OMITTED_FALLBACK };
      }
      if (part.type === "tool-result" && part.output !== null && typeof part.output === "object") {
        const output = part.output as { type?: unknown; value?: unknown };
        if (output.type === "content" && Array.isArray(output.value)) {
          const value = (output.value as Array<Record<string, unknown>>).map((inner) =>
            inner.type === "file" ? { type: "text", text: IMAGE_OMITTED_FALLBACK } : inner
          );
          changed = true;
          return { ...part, output: { ...output, value } };
        }
      }
      return part;
    });
    return changed ? ({ ...message, content } as ModelMessage) : message;
  });
}

/** How many request images one prompt carries, for the on-device estimate. */
function imageParts(messages: readonly ModelMessage[]): number {
  let count = 0;
  for (const message of messages) {
    if (typeof message.content === "string") continue;
    for (const part of message.content as Array<Record<string, unknown>>) {
      if (part.type === "file" && typeof part.mediaType === "string" && part.mediaType.startsWith("image/")) count += 1;
      if (part.type === "tool-result" && part.output !== null && typeof part.output === "object") {
        const output = part.output as { type?: unknown; value?: unknown };
        if (output.type === "content" && Array.isArray(output.value)) {
          for (const inner of output.value as Array<Record<string, unknown>>) {
            if (inner.type === "file") count += 1;
          }
        }
      }
    }
  }
  return count;
}

/** A 400 that names images is the route refusing them, not a bad turn. */
function looksLikeImageRejection(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (!message.includes("image") && !message.includes("vision")) return false;
  return /400|invalid|unsupported|not support|content/.test(message);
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
  /**
   * The conversation id this planner belongs to. Sent in `sessionHeader`, for
   * routes that require a per-conversation identity (OpenCode Go).
   */
  sessionId?: string;
  /** Header to carry `sessionId` in; absent means the route needs no header. */
  sessionHeader?: string;
  model: string;
  system: string;
  history: readonly ConversationMessage[];
  reasoning?: ReasoningMode;
  reasoningEffort?: ReasoningEffort;
  temperature?: number;
  maxOutputTokens?: number;
  onRecord?: (record: ConversationRecord) => void;
  vision?: boolean;
  resolveImage?: ImageResolver;
  promptImages?: ImageRef[];
  resume?: boolean;
  inbox?: () => Array<{ kind?: "steer" | "context" | "event"; text: string; images?: ImageRef[] }>;
};

/** Convenience factory so the cell does not import the provider package. */
export function createDeepSeekConversationPlanner(options: DeepSeekConversationPlannerOptions): Planner {
  const headers =
    options.sessionHeader !== undefined && options.sessionId !== undefined && options.sessionId !== ""
      ? { [options.sessionHeader]: options.sessionId }
      : undefined;
  const provider = createDeepSeek({
    apiKey: options.apiKey,
    ...(options.baseURL === undefined ? {} : { baseURL: options.baseURL }),
    ...(headers === undefined ? {} : { headers })
  });
  return createConversationPlanner({
    model: provider(options.model),
    system: options.system,
    history: options.history,
    ...(options.reasoning === undefined ? {} : { reasoning: options.reasoning }),
    ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.maxOutputTokens === undefined ? {} : { maxOutputTokens: options.maxOutputTokens }),
    ...(options.onRecord === undefined ? {} : { onRecord: options.onRecord }),
    ...(options.vision === undefined ? {} : { vision: options.vision }),
    ...(options.resolveImage === undefined ? {} : { resolveImage: options.resolveImage }),
    ...(options.promptImages === undefined ? {} : { promptImages: options.promptImages }),
    ...(options.resume === undefined ? {} : { resume: options.resume }),
    ...(options.inbox === undefined ? {} : { inbox: options.inbox })
  });
}
