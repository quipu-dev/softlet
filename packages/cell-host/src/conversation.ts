/**
 * Session records → provider-neutral conversation.
 *
 * `message/*` records are authoritative. Sessions written before the message
 * format are projected from `turn/*` + `tool/*`, with synthetic tool ids; the
 * result is sanitized so an interrupted turn cannot leave a tool call without
 * its result.
 */
import type { ConversationMessage, ConversationToolCall } from "@softlet/planner";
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

function fromMessages(records: readonly SessionRecord[], model: string | undefined, onDrop: () => void): ConversationMessage[] {
  const messages: ConversationMessage[] = [];
  for (const record of records) {
    switch (record.type) {
      case "message/user": {
        const text = string(record.data.text);
        if (text !== "") messages.push({ role: "user", text });
        break;
      }
      case "message/assistant": {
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
        messages.push({
          role: "tool",
          toolCallId,
          name: string(record.data.name) || "tool",
          text: string(record.data.text),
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
  return messages;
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
    const keptCalls = calls.filter((call) => resultIds.has(call.id));
    const keptIds = new Set(keptCalls.map((call) => call.id));
    const keptResults = results.filter((result) => result.role === "tool" && keptIds.has(result.toolCallId));

    if (keptCalls.length === 0 && (message.text === undefined || message.text === "") && (message.reasoning === undefined || message.reasoning === "")) {
      index = cursor - 1;
      continue;
    }
    out.push({ ...message, ...(keptCalls.length === 0 ? { toolCalls: undefined } : { toolCalls: keptCalls }) });
    out.push(...keptResults);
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
