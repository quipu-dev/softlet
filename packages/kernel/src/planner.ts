// Modified from @agentic-kernel/core 0.9.0: trimmed for this cell (ADR-SSF2QWMF).
/**
 * The planner seam: the only thing the runtime asks for, one planning round at
 * a time. The fake/rule-based planners upstream ships for testing were trimmed
 * away (ADR-SSF2QWMF); a test writes its own stub in a few lines.
 */
import type { Action, AgentContext, PlannerChunk, TokenUsage } from "./contracts.js";

/** Reports token usage for the model call(s) behind one planning round. Optional and
 * non-breaking — planners that can't measure usage simply never call it. The runtime
 * records each report as a `token_usage` event and aggregates `state.tokenUsage`. */
export type UsageReporter = (usage: TokenUsage) => void;

export type Planner = {
  /**
   * Produce the next step. Returning a single `Action` is the common case.
   * Returning an `Action[]` requests a PARALLEL TOOL BATCH: every element must be
   * a `tool_call`, and the runtime dispatches them through the `ToolScheduler`
   * (concurrency-safe reads run in parallel; write/destructive tools act as
   * ordering barriers; observation order is preserved).
   *
   * `onChunk` (optional) lets the planner stream reasoning/text as it arrives.
   * `onUsage` (optional) lets the planner report token usage for this round.
   */
  plan(
    context: AgentContext,
    onChunk?: (chunk: PlannerChunk) => void,
    onUsage?: UsageReporter
  ): Action | Action[] | Promise<Action | Action[]>;
  planStream?(
    context: AgentContext,
    onUsage?: UsageReporter
  ): AsyncIterable<PlannerChunk | Action | Action[]>;
};
