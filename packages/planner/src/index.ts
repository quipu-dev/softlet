export { createAiPlanner, createDeepSeekPlanner } from "./ai-planner.js";
export {
  createConversationPlanner,
  createDeepSeekConversationPlanner,
  toModelMessages,
  type ConversationMessage,
  type ConversationRecord,
  type ConversationToolCall,
  type ConversationPlannerOptions,
  type DeepSeekConversationPlannerOptions
} from "./conversation.js";
export { DEFAULT_MODEL_PROFILE, parseModelProfile } from "./profile.js";
export type { ModelProfile, ModelProvider, ProfileParseResult, ReasoningMode } from "./profile.js";
export type { AiPlannerOptions, DeepSeekPlannerOptions } from "./ai-planner.js";
export { SYSTEM_PROMPT, buildUserPrompt } from "./prompt.js";
export { currentRunSignal, runSignal, withRunSignal } from "./signal.js";

import type { Action, AgentContext, Planner } from "@softlet/kernel";

export type ScriptPlannerOptions = {
  /** Build the reply text. Defaults to echoing the task input. */
  reply?: (context: AgentContext) => string;
  now?: () => string;
  nextId?: () => string;
};

/**
 * Scripted planner for tests and for hosts without credentials. No model call,
 * no tools, one `final_answer` per step.
 */
export function createScriptPlanner(options: ScriptPlannerOptions = {}): Planner {
  const now = options.now ?? (() => new Date().toISOString());
  let counter = 0;
  const nextId = options.nextId ?? (() => `action-${++counter}`);

  return {
    plan(context: AgentContext): Action {
      const content = options.reply?.(context) ?? `received: ${context.task.input}`;
      return { id: nextId(), type: "final_answer", content, createdAt: now() };
    }
  };
}
