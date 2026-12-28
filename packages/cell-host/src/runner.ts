/** Kernel-backed cell runner: messages, tools, events and the chat transcript. */
import {
  BasicPolicy,
  InMemoryStateStore,
  NoopMemory,
  createAgentEngine,
  type Agent,
  type AgentEvent,
  type AgentResult,
  type JsonObject,
  type Planner
} from "@softlet/kernel";
import {
  createDeepSeekConversationPlanner,
  imageRefOf,
  withRunSignal,
  type ConversationRecord,
  type ImageRef,
  type ModelProfile
} from "@softlet/planner";
import { appendRecord, type LiveSession } from "@softlet/session";
import { buildSystemPrompt } from "./prompt.js";
import { ensureBlocks, pendingBlockUpdates } from "./blocks.js";
import { blockLabel } from "./history.js";
import { CELL_TOOL_NAMES, createCellTools } from "./tools.js";
import type { ApplyResult } from "./state.js";
import { projectConversation } from "./conversation.js";
import type { InboxMessage, SessionInbox } from "./inbox.js";
import { ensureSessionTitle } from "./title.js";
import { ensurePrompt } from "./prompt-snapshot.js";
import { resumeNotice } from "./resume-notice.js";
import { INTERRUPTED_RESULT, type ResumeMode, type ResumeReason } from "./turn.js";
import type { AttachmentStore } from "./attachments.js";
import type { JobService } from "./jobs.js";

export type CellProfile = ModelProfile;

export type CellRunResult = {
  status: AgentResult["status"];
  output?: string;
  error?: string;
  steps: number;
  /** Full assistant text produced by the run, when any. */
  text?: string;
};

export type Emit = (event: Record<string, unknown>) => void;

/** The cell's own `AGENTS.md`, prepended to the protocol so it is load-bearing. */
export class CellRunner {
  readonly #apiKey?: string;
  readonly #name: string;
  readonly #profile: CellProfile;
  readonly #onApply?: (handoff?: { session: string; turnId: string }) => Promise<ApplyResult>;
  readonly #attachments?: AttachmentStore;
  readonly #jobs: JobService;
  readonly #maxFailures?: number;

  constructor(options: {
    name: string;
    apiKey?: string;
    profile: CellProfile;
    jobs: JobService;
    onApply?: (handoff?: { session: string; turnId: string }) => Promise<ApplyResult>;
    attachments?: AttachmentStore;
    /** Failed observations before a turn stops; omitted means no failure cap. */
    maxFailures?: number;
  }) {
    this.#name = options.name;
    this.#apiKey = options.apiKey;
    this.#profile = options.profile;
    this.#jobs = options.jobs;
    this.#onApply = options.onApply;
    this.#attachments = options.attachments;
    this.#maxFailures = options.maxFailures;
  }

  get ready(): boolean {
    return this.#apiKey !== undefined;
  }

  async run(
    text: string,
    options: {
      session: LiveSession;
      cellRoot: string;
      emit: Emit;
      signal?: AbortSignal;
      /** Pictures the reader attached to this prompt, already admitted. */
      images?: ImageRef[];
      /** Continue a turn that was interrupted instead of starting a new one. */
      resume?: {
        turnId: string;
        /** Total continuations so far, for the record. */
        attempt: number;
        mode: ResumeMode;
        reason: ResumeReason;
        /** Which continuation of this mode this is, for the notice. */
        modeAttempt?: number;
        /** The mode's ceiling, for the notice. */
        limit?: number;
        /** Which budget stopped the turn, for a manual resume after a limit. */
        budget?: "auto" | "force";
        /** Whether the log ends on half-written assistant text. */
        hasDraft?: boolean;
      };
      /** The host's turn id, so health can report it before the run settles. */
      turnId?: string;
      /**
       * Messages the reader types while this run is in flight. Read once before
       * every request; anything the history already covers is dropped.
       */
      inbox?: SessionInbox;
      /**
       * Why an abort happened: a hot replacement hands the turn over instead of
       * calling it a reader's stop.
       */
      interruptedReason?: () => "user" | "restart" | "reload";
      /** Called once when an apply observation says the generation swapped. */
      abortForHandoff?: () => void;
    }
  ): Promise<CellRunResult> {
    const apiKey = this.#apiKey;
    if (apiKey === undefined) throw new Error("no_api_key");

    // Snapshot the profile for this turn: saving a new profile only affects the
    // next turn, never a run that is already using the old planner settings.
    const profile = this.#profile;
    const { session, cellRoot, emit, signal } = options;
    const runId = `run-${Date.now()}`;
    const turnId = options.resume?.turnId ?? options.turnId ?? `turn-${Date.now()}`;
    let draftId = 0;
    let draftText = "";
    let draftThinking = "";
    let lastFlush = 0;

    /** Write what has streamed so far, at most every 400ms. */
    const flushDraft = (force = false): void => {
      if (!force && Date.now() - lastFlush < 400) return;
      if (draftText === "" && draftThinking === "") return;
      lastFlush = Date.now();
      appendRecord(session, "assistant/partial", { runId, draftId: `${runId}:${draftId}`, text: draftText, thinking: draftThinking });
      draftText = "";
      draftThinking = "";
    };

    // Blocks a session holds (identity, conventions, catalog) are written
    // before the projection, so the turn that installs them already carries
    // them and later turns project them from the log like any other message.
    const blockInput = { cellRoot, name: this.#name };
    const installed = ensureBlocks(session, blockInput);
    const history = projectConversation(session.records(), {
      model: profile.model,
      onDropReasoning: (count) => appendRecord(session, "reasoning/dropped", { count, model: profile.model })
    });
    // The last record this run's history covers. A steering message at or below
    // it is already in `history`, so the inbox must not hand it over again.
    const baseline = session.records().at(-1)?.seq ?? 0;
    const inbox = options.inbox;
    const images = options.images ?? [];
    if (options.resume === undefined) {
      appendRecord(session, "turn/start", { turnId, text, ...(images.length === 0 ? {} : { images }) });
      appendRecord(session, "message/user", { text, ...(images.length === 0 ? {} : { images }) });
      appendRecord(session, "turn/user", { text, ...(images.length === 0 ? {} : { images }) });
      // The first message names the session; later turns leave the title alone.
      ensureSessionTitle(session, text);
    } else {
      // Continuing an interrupted turn: its prompt is already in the log, so
      // only the continuation and the reminder are written. The half-written
      // text is already projected from `assistant/partial` as the last message.
      const notice = resumeNotice({
        reason: options.resume.reason,
        mode: options.resume.mode,
        hasDraft: options.resume.hasDraft === true,
        ...(options.resume.modeAttempt === undefined ? {} : { attempt: options.resume.modeAttempt }),
        ...(options.resume.limit === undefined ? {} : { limit: options.resume.limit }),
        ...(options.resume.budget === undefined ? {} : { budget: options.resume.budget })
      });
      appendRecord(session, "turn/resume", {
        turnId,
        attempt: options.resume.attempt,
        mode: options.resume.mode,
        reason: options.resume.reason
      });
      // A reload handoff continues at a tool boundary: the log already ends on
      // the apply tool result, so the model needs no user-visible interruption
      // notice and no extra context. The notice stays in the record for the
      // reader (silent notices are skipped by the model projection).
      const silent = options.resume.mode === "reload";
      appendRecord(session, "message/notice", { text: notice, ...(silent ? { silent: true } : {}) });
      if (!silent) {
        // The projection above ran before these records were written, so the
        // notice is not in it. Put it on the history as the last user turn: the
        // model continues the draft instead of restarting from the prompt.
        history.push({ role: "user", text: `（运行时通知）${notice}` });
      }
    }

    const persist = (record: ConversationRecord): void => {
      if (record.kind === "assistant") {
        appendRecord(session, "message/assistant", {
          text: record.text,
          ...(record.reasoning === undefined ? {} : { reasoning: record.reasoning }),
          ...(record.toolCalls === undefined ? {} : { toolCalls: record.toolCalls }),
          model: profile.model,
          // The message owns the text this draft was accumulating.
          draftId: `${runId}:${draftId}`
        });
        draftText = "";
        draftThinking = "";
        draftId += 1;
      } else {
        appendRecord(session, "message/tool", {
          toolCallId: record.toolCallId,
          name: record.name,
          text: record.text,
          ...(record.image === undefined ? {} : { image: record.image }),
          ...(record.isError === true ? { isError: true } : {})
        });
      }
    };

    // Frozen per session: the prompt is the first token of every request, so
    // rebuilding it after an `AGENTS.md` edit would drop the whole prefix cache.
    const prompt = ensurePrompt(session, () => buildSystemPrompt());
    const system = prompt.text;
    // The page hears about what this turn installed right away: these records
    // are written before the first request, so waiting for the turn to end
    // would leave the loading turn invisible for the whole run. The frozen
    // prompt is announced first, above the blocks, exactly as the history
    // projection shows it.
    if (prompt.created === true) {
      emit({
        type: "context",
        block: "system_prompt",
        label: "系统提示词",
        title: "系统提示词",
        mode: "load",
        text: system
      });
    }
    for (const loaded of installed) {
      emit({ type: "context", block: loaded.block, label: blockLabel(loaded.block), mode: "load", text: loaded.text });
    }

    const planner: Planner = createDeepSeekConversationPlanner({
      apiKey,
      baseURL: profile.baseURL,
      model: profile.model,
      sessionId: options.session.id,
      ...(profile.sessionHeader === undefined ? {} : { sessionHeader: profile.sessionHeader }),
      reasoning: profile.reasoning,
      ...(profile.reasoningEffort === undefined ? {} : { reasoningEffort: profile.reasoningEffort }),
      system,
      history,
      ...(profile.temperature === undefined ? {} : { temperature: profile.temperature }),
      ...(profile.maxOutputTokens === undefined ? {} : { maxOutputTokens: profile.maxOutputTokens }),
      onRecord: persist,
      // The reader's pictures for this turn: the log projection happened before
      // the prompt was recorded, so they have to ride on the message the
      // planner adds itself.
      promptImages: images,
      // On a resume the history already ends with the prompt and the notice;
      // adding the prompt again would ask the model to start over.
      ...(options.resume === undefined ? {} : { resume: true }),
      ...(inbox === undefined
        ? {}
        : {
            inbox: () => {
              // Blocks that moved since the last request join this one: the log
              // keeps every version, the model reads the newest.
              for (const update of pendingBlockUpdates(session, blockInput)) {
                inbox.deliverContext(session, {
                  block: update.block,
                  digest: update.digest,
                  text: update.text,
                  ...(update.names === undefined ? {} : { names: update.names }),
                  ...(update.change === undefined ? {} : { change: update.change }),
                  turnId
                });
              }
              const fresh = inbox.drain(baseline);
              // What this request carried, as a fact in the log: a sentence is
              // "delivered" when it is written, but "read" only when a request
              // lists it. The transcript needs both to tell a sentence the model
              // acted on from one that arrived while it was already answering.
              //
              // Written on every request, empty list included: the record's
              // existence is what tells a session "this host reports what it
              // read" apart from a log written before it did. A session whose
              // every sentence went unread would otherwise look like an old one.
              appendRecord(session, "turn/request", {
                ...(turnId === undefined ? {} : { turnId }),
                seqs: fresh.map((message) => message.seq)
              });
              // Everything the request just took reaches the page in the order
              // it entered the request. A block can be shown where it changed;
              // a steering sentence becomes a transcript row now, at the
              // request boundary, and never at its delivery position.
              for (const event of requestEvents(fresh)) emit(event);
              return fresh;
            }
          }),
      // A profile that names a text-only route gets placeholders instead of a
      // request the provider would reject.
      vision: profile.inputModalities === undefined || profile.inputModalities.includes("image"),
      ...(this.#attachments === undefined
        ? {}
        : {
            resolveImage: (ref: ImageRef) => {
              try {
                return { data: this.#attachments?.read(ref) ?? new Uint8Array(), mediaType: ref.mediaType };
              } catch {
                return undefined;
              }
            }
          })
    });

    const tools = createCellTools({
      cellRoot,
      jobs: this.#jobs,
      sessionId: options.session.id,
      ...(options.turnId === undefined ? {} : { turnId: options.turnId }),
      ...(this.#onApply === undefined
        ? {}
        : {
            onApply: (handoff?: { session: string; turnId: string }) =>
              this.#onApply?.(handoff ?? { session: options.session.id, turnId }) as Promise<ApplyResult>
          }),
      ...(this.#attachments === undefined ? {} : { attachments: this.#attachments })
    });
    const engine = createAgentEngine({
      planner,
      policy: new BasicPolicy({
        maxSteps: Number.POSITIVE_INFINITY,
        ...(this.#maxFailures === undefined ? {} : { maxFailures: this.#maxFailures }),
        allowedTools: [...CELL_TOOL_NAMES]
      }),
      stateStore: new InMemoryStateStore(),
      toolRegistry: tools,
      memory: new NoopMemory(),
      // The kernel's `contextLimit` bounds recent items, not model tokens;
      // this cell keeps the whole run visible to the model.
      contextLimit: 1_000_000
    });

    const agent: Agent = {
      id: this.#name,
      name: this.#name,
      role: "builder",
      goal: "把用户想要的功能写进这个 cell 的源码",
      instructions: "整个文件夹都是可改源码；改完 packages/ 后用 apply 让改动热替换生效。",
      tools: [...CELL_TOOL_NAMES],
      maxSteps: 10_000
    };

    let toolSteps = 0;
    const calls = new Map<string, string>();
    /** Calls dispatched but not observed yet: a stop or a failure still owes them an ending. */
    const openCalls = new Map<string, string>();

    const observer = {
      emit: async (event: AgentEvent): Promise<void> => {
        const payload = asRecord(event.payload);
        switch (event.type) {
          case "reasoning_chunk": {
            const content = typeof payload.content === "string" ? payload.content : "";
            if (content === "") break;
            if (payload.chunkType === "thinking") draftThinking += content;
            else draftText += content;
            flushDraft();
            emit({ type: payload.chunkType === "thinking" ? "thinking" : "text", text: content });
            break;
          }
          case "action_selected": {
            if (payload.actionType !== "tool_call") break;
            const action = asRecord(payload.action);
            const actionId = typeof action.id === "string" ? action.id : undefined;
            const name = typeof action.toolName === "string" ? action.toolName : "tool";
            const args = asRecord(action.arguments);
            if (actionId !== undefined) calls.set(actionId, name);
            if (actionId !== undefined) openCalls.set(actionId, name);
            toolSteps += 1;
            flushDraft(true);
            emit({ type: "tool", phase: "call", name, arguments: args, ...(actionId === undefined ? {} : { toolCallId: actionId }) });
            appendRecord(session, "tool/call", { name, arguments: args, ...(actionId === undefined ? {} : { toolCallId: actionId }) });
            break;
          }
          case "tool_progress": {
            const text = typeof payload.text === "string" ? payload.text : "";
            if (text === "") break;
            const actionId = typeof payload.actionId === "string" ? payload.actionId : undefined;
            const name = actionId === undefined ? "tool" : calls.get(actionId) ?? "tool";
            emit({ type: "tool", phase: "output", name, text, ...(actionId === undefined ? {} : { toolCallId: actionId }) });
            break;
          }
          case "observation_recorded": {
            const observation = asRecord(payload.observation);
            const actionId = typeof observation.actionId === "string" ? observation.actionId : undefined;
            const name = actionId === undefined ? "tool" : calls.get(actionId) ?? "tool";
            const ok = observation.success === true;
            const preview = previewOf(observation);
            const picture = imageOf(observation);
            if (actionId !== undefined) openCalls.delete(actionId);
            flushDraft(true);
            emit({
              type: "tool",
              phase: "result",
              name,
              ok,
              preview,
              ...(actionId === undefined ? {} : { toolCallId: actionId }),
              ...(picture === undefined ? {} : { image: picture.image, sourcePath: picture.sourcePath })
            });
            appendRecord(session, "tool/result", {
              name,
              ok,
              preview,
              ...(actionId === undefined ? {} : { toolCallId: actionId }),
              ...(picture === undefined ? {} : { image: picture.image, sourcePath: picture.sourcePath })
            });
            // A successful apply swapped the generation. Record the tool
            // message the planner would write on its next request (this step
            // stops before that request), then abort at this exact boundary so
            // the old runner spends no extra model call; the new generation
            // continues the turn with the tool result in history. The verdict
            // is the structured result, never a substring of its rendering.
            const outcome = asRecord(observation.result);
            if (name === "apply" && ok && outcome.reloaded === true) {
              const callId = providerCallId(session, name) ?? actionId;
              appendRecord(session, "message/tool", {
                name,
                text: preview,
                ...(callId === undefined ? {} : { toolCallId: callId })
              });
              options.abortForHandoff?.();
            }
            break;
          }
          case "token_usage": {
            const input = numberOr(payload.inputTokens);
            const output = numberOr(payload.outputTokens);
            const total = numberOr(payload.totalTokens);
            const cacheRead = numberOr(payload.cacheReadTokens);
            const cacheWrite = numberOr(payload.cacheWriteTokens);
            const uncached = numberOr(payload.uncachedInputTokens);
            const reasoning = numberOr(payload.reasoningTokens);
            const estimated = asRecord(payload.metadata).estimated === true;
            emit({
              type: "usage",
              ...(input === undefined ? {} : { input }),
              ...(output === undefined ? {} : { output }),
              ...(total === undefined ? {} : { total }),
              ...(cacheRead === undefined ? {} : { cacheRead }),
              ...(cacheWrite === undefined ? {} : { cacheWrite }),
              ...(uncached === undefined ? {} : { uncached }),
              ...(reasoning === undefined ? {} : { reasoning }),
              ...(estimated ? { estimated } : {})
            });
            appendRecord(session, "usage", {
              input: input ?? 0,
              output: output ?? 0,
              total: total ?? 0,
              ...(cacheRead === undefined ? {} : { cacheRead }),
              ...(cacheWrite === undefined ? {} : { cacheWrite }),
              ...(uncached === undefined ? {} : { uncached }),
              ...(reasoning === undefined ? {} : { reasoning }),
              ...(estimated ? { estimated } : {}),
              ...(typeof payload.model === "string" ? { model: payload.model } : {})
            });
            break;
          }
          default:
            break;
        }
      }
    };

    const result = await withRunSignal(signal, () =>
      engine.run({
        agent,
        task: { id: `task-${Date.now()}`, input: text },
        host: {
          tenantId: this.#name,
          workspaceId: "main",
          principal: { id: "user", type: "user", tenantId: this.#name },
          effectiveScopes: ["app.read", "app.write", "shell"],
          traceId: `trace-${Date.now()}`
        },
        observer,
        ...(signal === undefined ? {} : { runtime: { abortSignal: signal } })
      })
    );

    const output = result.status === "completed" ? result.output : undefined;
    const error = result.status === "completed"
      ? undefined
      : result.status === "failed"
        ? result.error
        : result.reason;
    flushDraft(true);
    // A batch that was cut short still owes its transcript an ending: recording
    // it here keeps the row from showing "running" forever, and the wording
    // says the call may or may not have taken effect.
    for (const [actionId, name] of openCalls) {
      emit({ type: "tool", phase: "result", name, ok: false, preview: INTERRUPTED_RESULT, toolCallId: actionId });
      appendRecord(session, "tool/result", { name, ok: false, preview: INTERRUPTED_RESULT, toolCallId: actionId });
    }
    openCalls.clear();
    // A stop is not a failure: it leaves a notice, not a red answer bubble.
    // The engine reports an aborted run as `failed` with reason `aborted`, so
    // the signal is the reliable way to tell a stop from a real failure.
    const stopped = signal?.aborted === true || result.status === "stopped";
    const interrupted = stopped ? (options.interruptedReason?.() ?? "user") : undefined;
    const answer = output ?? (stopped || error === undefined ? "" : `（这一轮失败：${error}）`);
    if (answer !== "") appendRecord(session, "turn/assistant", { text: answer });
    if (result.status !== "completed") {
      // Failures and aborts are visible in `.softlet/run.log`, not only in the browser.
      console.warn(`[cell] turn ${stopped ? "stopped" : "failed"}: ${error ?? result.status}`);
      // A reload handoff's continuation notice is written by the next
      // generation; writing a second one here would duplicate the same fact.
      if (interrupted !== "reload") {
        appendRecord(session, "message/notice", {
          text:
            interrupted === "restart"
              ? "这一轮因重启结束；重启后不会自动续跑，可以手动继续。"
              : stopped
                ? `这一轮已停止：${error ?? "stopped"}`
                : `这一轮未完成：${error ?? result.status}`
        });
      }
    }
    emit({ type: "done", status: result.status, text: answer });
    // Close the turn last, after every message and notice it owns. A stopped
    // turn closes as interrupted: the reader can ask to continue it, but the
    // host never continues it on its own.
    appendRecord(session, "turn/end", {
      turnId,
      status: stopped ? "interrupted" : result.status === "completed" ? "done" : "failed",
      ...(interrupted === undefined ? {} : { reason: interrupted })
    });
    return {
      status: result.status,
      ...(output === undefined ? {} : { output, text: output }),
      ...(error === undefined ? {} : { error }),
      steps: toolSteps
    };
  }
}

/**
 * The live events for the messages a request just took.
 *
 * The order is the request's order, not grouped by kind: a steering sentence
 * and a block update carried by the same request must keep their relative
 * position on screen.
 */
export function requestEvents(fresh: readonly InboxMessage[]): Array<Record<string, unknown>> {
  return fresh.map((message) =>
    message.kind === "steer"
      ? {
          type: "steer",
          seq: message.seq,
          text: message.text,
          ...(message.time === undefined ? {} : { time: message.time }),
          ...(message.images === undefined ? {} : { images: message.images })
        }
      : {
          type: "context",
          block: message.block ?? "",
          label: blockLabel(message.block ?? ""),
          mode: message.mode ?? "update",
          text: message.text,
          ...(message.change === undefined ? {} : { change: message.change })
        }
  );
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** A finite number from an event payload, or undefined when the adapter said nothing. */
function numberOr(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** A picture result names a stored attachment; the bytes never enter the log. */
function imageOf(
  observation: Record<string, unknown>
): { image: ImageRef; sourcePath?: string } | undefined {
  const result = observation.result;
  const image = imageRefOf(result);
  if (image === undefined) return undefined;
  const record = result as Record<string, unknown>;
  return { image, ...(typeof record.path === "string" ? { sourcePath: record.path } : {}) };
}

/**
 * The provider's tool-call id for the latest assistant call with this name.
 * The planner maps kernel action ids back to provider ids only when it next
 * plans; on a reload handoff the persisted tool message has to pair with the
 * assistant message that is already in the log.
 */
function providerCallId(session: LiveSession, name: string): string | undefined {
  const records = session.records();
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record === undefined) continue;
    if (record.type === "turn/start") return undefined;
    if (record.type !== "message/assistant") continue;
    const toolCalls = record.data.toolCalls;
    if (!Array.isArray(toolCalls)) continue;
    for (let at = toolCalls.length - 1; at >= 0; at -= 1) {
      const call = toolCalls[at];
      if (call === null || typeof call !== "object" || Array.isArray(call)) continue;
      const entry = call as Record<string, unknown>;
      if (entry.name === name && typeof entry.id === "string") return entry.id;
    }
  }
  return undefined;
}

function previewOf(observation: Record<string, unknown>): string {
  const picture = imageOf(observation);
  if (picture !== undefined) {
    const { image } = picture;
    const size = `${image.width}×${image.height}`;
    const bytes = ` · ${Math.max(1, Math.round(image.bytes / 1024))} KB`;
    return `图片 ${size}（${bytes}）`;
  }
  if (typeof observation.error === "string" && observation.error !== "") return observation.error;
  const result = observation.result;
  if (typeof result === "string") return result;
  try {
    return JSON.stringify(result ?? null);
  } catch {
    return "";
  }
}
