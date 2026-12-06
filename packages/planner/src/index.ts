export { createAiPlanner, createDeepSeekPlanner, emittedActionSchema } from "./ai-planner.js";
export type { AiPlannerOptions, DeepSeekPlannerOptions } from "./ai-planner.js";
export { SYSTEM_PROMPT, buildUserPrompt } from "./prompt.js";

import type { Action, AgentContext, Planner } from "@softlet/kernel";

export type ScriptPlannerOptions = {
  /** Build the reply text. Defaults to echoing the task input. */
  reply?: (context: AgentContext) => string;
  now?: () => string;
  nextId?: () => string;
};

/**
 * M0 planner: no model call, no tools, one `final_answer` per step.
 *
 * It exists so the host can exercise the kernel boundary end to end before any
 * provider is wired in. The AI SDK adapter replaces it; nothing outside this
 * package depends on its choice of action.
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
