/**
 * Session records → provider-neutral conversation.
 *
 * `message/*` records are authoritative. Sessions written before the message
 * format are projected from `turn/*` + `tool/*`, with synthetic tool ids; the
 * result is sanitized so an interrupted turn cannot leave a tool call without
 * its result.
 */
import type { ConversationMessage, ConversationToolCall, ImageRef } from "@softlet/planner";
import type { SessionRecord } from "@softlet/session";

export type ProjectionOptions = {
  /** Target model. Reasoning produced by another model is dropped. */
  model?: string;
  /** Called once when cross-model reasoning is dropped. */
  onDropReasoning?: (count: number) => void;
};

export function projectConversation(
  records: readonly SessionRecord[],
  options: ProjectionOptions = {}
): ConversationMessage[] {
  let dropped = 0;
  const messages = records.some((record) => record.type.startsWith("message/"))
    ? fromMessages(records, options.model, () => (dropped += 1))
    : fromLegacy(records);
  if (dropped > 0) options.onDropReasoning?.(dropped);
  return sanitize(messages);
}

/**
 * The half-written text the log ends on, if any. Mirrors the draft rules in
 * {@link fromMessages}: a new turn abandons it, a finished message owns it, and
 * an interrupted turn keeps it for the continuation.
 */
export function trailingDraft(records: readonly SessionRecord[]): string {
  let draft = "";
  for (const record of records) {
    switch (record.type) {
      case "assistant/partial":
        draft += string(record.data.text);
        break;
      case "turn/start":
        draft = "";
        break;
      case "turn/end":
        if (string(record.data.status) !== "interrupted") draft = "";
        break;
      case "message/assistant":
        draft = "";
        break;
      default:
        break;
    }
  }
  return draft;
}

function fromMessages(records: readonly SessionRecord[], model: string | undefined, onDrop: () => void): ConversationMessage[] {
  const messages: ConversationMessage[] = [];
  /** Text streamed since the last finished message; the turn's unfinished tail. */
  let draft = "";
  for (const record of records) {
    switch (record.type) {
      case "assistant/partial": {
        // A draft is what the model was writing when the turn was interrupted.
        // It is not a message until a `message/assistant` owns it, so it stays
        // here and is appended as the last assistant turn when the log ends.
        draft += string(record.data.text);
        break;
      }
      case "turn/start": {
        // A new turn abandons whatever draft the previous one left behind:
        // an unfinished answer only continues while it is still the last turn.
        draft = "";
        break;
      }
      case "turn/end": {
        // A finished turn's draft is settled; an interrupted (stopped) one is
        // kept, because the reader may ask to continue exactly that answer.
        if (string(record.data.status) !== "interrupted") draft = "";
        break;
      }
      case "message/user": {
        const text = string(record.data.text);
        const images = imageRefs(record.data.images);
        if (text !== "" || (images !== undefined && images.length > 0)) {
          messages.push({
            role: "user",
            text,
            ...(images === undefined || images.length === 0 ? {} : { images })
          });
        }
        break;
      }
      case "message/assistant": {
        // A finished message owns the text this draft was accumulating.
        draft = "";
        const text = string(record.data.text);
        const reasoning = string(record.data.reasoning);
        const toolCalls = parseToolCalls(record.data.toolCalls);
        const recordedModel = string(record.data.model);
        const foreign = reasoning !== "" && model !== undefined && recordedModel !== "" && recordedModel !== model;
        if (foreign) onDrop();
        const keepReasoning = reasoning !== "" && !foreign;
        if (text === "" && !keepReasoning && toolCalls.length === 0) break;
        messages.push({
          role: "assistant",
          ...(text === "" ? {} : { text }),
          ...(keepReasoning ? { reasoning } : {}),
          ...(toolCalls.length === 0 ? {} : { toolCalls }),
          ...(recordedModel === "" ? {} : { model: recordedModel })
        });
        break;
      }
      case "message/tool": {
        const toolCallId = string(record.data.toolCallId);
        if (toolCallId === "") break;
        const image = imageRef(record.data.image);
        messages.push({
          role: "tool",
          toolCallId,
          name: string(record.data.name) || "tool",
          text: string(record.data.text),
          ...(image === undefined ? {} : { image }),
          ...(record.data.isError === true ? { isError: true } : {})
        });
        break;
      }
      case "message/notice": {
        const text = string(record.data.text);
        if (text !== "") messages.push({ role: "user", text: `（运行时通知）${text}` });
        break;
      }
      default:
        break;
    }
  }
  // A draft the log ends on is the interrupted turn's half-written answer. The
  // model gets it as its own last message so it continues instead of restarting.
  if (draft !== "") messages.push({ role: "assistant", text: draft });
  return messages;
}

/** One stored image reference, when the record carries a well-formed one. */
function imageRef(value: unknown): ImageRef | undefined {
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

function imageRefs(value: unknown): ImageRef[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const refs = value.map(imageRef).filter((ref): ref is ImageRef => ref !== undefined);
  return refs.length === 0 ? undefined : refs;
}

/** Old sessions: user/assistant text only; tool records have no provider ids. */
function fromLegacy(records: readonly SessionRecord[]): ConversationMessage[] {
  const messages: ConversationMessage[] = [];
  for (const record of records) {
    switch (record.type) {
      case "turn/user": {
        const text = string(record.data.text);
        if (text !== "") messages.push({ role: "user", text });
        break;
      }
      case "turn/assistant": {
        const text = string(record.data.text);
        if (text !== "") messages.push({ role: "assistant", text });
        break;
      }
      case "transaction/reject": {
        const error = string(record.data.error);
        messages.push({ role: "user", text: `（运行时通知）上一轮改动未生效：${error}` });
        break;
      }
      default:
        break;
    }
  }
  return messages;
}

/** Drop tool calls without contiguous results, and orphan tool results. */
function sanitize(messages: readonly ConversationMessage[]): ConversationMessage[] {
  const out: ConversationMessage[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message === undefined) continue;

    if (message.role === "tool") continue; // handled below the assistant that owns it

    if (message.role === "user") {
      out.push(message);
      continue;
    }

    const calls = message.toolCalls ?? [];
    const results: ConversationMessage[] = [];
    let cursor = index + 1;
    while (cursor < messages.length && messages[cursor]?.role === "tool") {
      results.push(messages[cursor] as ConversationMessage);
      cursor += 1;
    }
    const resultIds = new Set(results.map((result) => (result.role === "tool" ? result.toolCallId : "")));
    // Every call stays: one without a result was interrupted mid-execution.
    const keptCalls = calls;
    const keptIds = new Set(keptCalls.map((call) => call.id));
    const keptResults = results.filter((result) => result.role === "tool" && keptIds.has(result.toolCallId));
    // The model has to know the call happened and that it may have taken
    // effect, before deciding to retry. Restore is at-most-once.
    const missing = keptCalls
      .filter((call) => !resultIds.has(call.id))
      .map(
        (call): ConversationMessage => ({
          role: "tool",
          toolCallId: call.id,
          name: call.name,
          text: "（这次工具调用没有结果：回合在执行中被中断。它可能已经生效，也可能没有；重试前先确认。）",
          isError: true
        })
      );

    if (keptCalls.length === 0 && (message.text === undefined || message.text === "") && (message.reasoning === undefined || message.reasoning === "")) {
      index = cursor - 1;
      continue;
    }
    out.push({ ...message, ...(keptCalls.length === 0 ? { toolCalls: undefined } : { toolCalls: keptCalls }) });
    out.push(...keptResults, ...missing);
    index = cursor - 1;
  }
  return out;
}

function parseToolCalls(value: unknown): ConversationToolCall[] {
  if (!Array.isArray(value)) return [];
  const calls: ConversationToolCall[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const id = string(record.id);
    const name = string(record.name);
    if (id === "" || name === "") continue;
    const args = record.arguments;
    calls.push({
      id,
      name,
      arguments: args !== null && typeof args === "object" && !Array.isArray(args) ? (args as ConversationToolCall["arguments"]) : {}
    });
  }
  return calls;
}

function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}
