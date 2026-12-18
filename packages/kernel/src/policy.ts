// Modified from @agentic-kernel/core 0.9.0: trimmed for this cell (ADR-SSF2QWMF).
/**
 * Policy seam. The engine asks the policy to authorize every action and, when
 * the policy offers it, to prune the tool list before planning. Only
 * `BasicPolicy` ships: an allow/deny/stop list keyed by tool name. The
 * permission tiers, the rule pipeline and the risk classifier were trimmed away
 * with the rest of the unused kernel (ADR-SSF2QWMF).
 */
import type {
  Action,
  Agent,
  AgentContextState,
  AgentState,
  HostContext,
  PolicyDecision,
  ToolDescription
} from "./contracts.js";

export type PolicyInput = {
  action: Action;
  state: AgentState;
  agent?: Agent;
  host?: HostContext;
};

export type FilterToolsInput = {
  agent: Agent;
  host: HostContext;
  state: AgentContextState;
};

export type PolicyManager = {
  validate(input: PolicyInput): Promise<PolicyDecision>;
  /**
   * OPTIONAL policy shaping BEFORE planning: prune (or narrow) the tools a
   * planner is even offered this round, so authorization can move up-front
   * (native tool-calling) instead of only rejecting after a wasted LLM turn.
   * The ContextBuilder consults it when present; a policy that omits it offers
   * every declared tool. Must be pure/side-effect-free.
   */
  filterTools?(
    tools: ToolDescription[],
    input: FilterToolsInput
  ): ToolDescription[] | Promise<ToolDescription[]>;
};

export type BasicPolicyConfig = {
  /** Planning rounds after which a tool call is stopped with `max_steps_reached`. */
  maxSteps: number;
  /** Tools the agent may call; anything else is denied with `tool_not_allowed`. */
  allowedTools: string[];
  /** Failed observations after which the run stops with `max_failures_reached`; omit to disable. */
  maxFailures?: number;
  /** Identical failing calls after which the call is denied as a stall. */
  repeatedActionThreshold?: number;
};

export class BasicPolicy implements PolicyManager {
  constructor(private readonly config: BasicPolicyConfig) {}

  async validate({ action, state }: PolicyInput): Promise<PolicyDecision> {
    if (action.type !== "tool_call") {
      return {
        decision: "allow",
        reason: "non_tool_action",
        sources: ["policy"]
      };
    }

    if (state.step >= this.config.maxSteps) {
      return {
        decision: "stop",
        reason: "max_steps_reached",
        sources: ["budget"]
      };
    }

    if (this.config.maxFailures !== undefined && state.failureCount >= this.config.maxFailures) {
      return {
        decision: "stop",
        reason: "max_failures_reached",
        sources: ["budget"]
      };
    }

    if (this.config.repeatedActionThreshold !== undefined && state.observations.length > 0) {
      // Serialize the candidate's arguments once and only compare against
      // same-tool actions whose observation failed — not every historical
      // action (that re-stringifies the whole history each round).
      const argumentsKey = JSON.stringify(action.arguments);
      let failedActionIds: Set<string> | undefined;
      let identicalFailedCount = 0;
      for (const previous of state.actions) {
        if (previous.type !== "tool_call" || previous.toolName !== action.toolName) {
          continue;
        }
        failedActionIds ??= new Set(
          state.observations.filter((obs) => !obs.success).map((obs) => obs.actionId)
        );
        if (
          failedActionIds.has(previous.id) &&
          JSON.stringify(previous.arguments) === argumentsKey
        ) {
          identicalFailedCount += 1;
        }
      }

      if (identicalFailedCount >= this.config.repeatedActionThreshold) {
        return {
          decision: "deny",
          reason: "repeated_failed_action",
          sources: ["policy", "stall_detector"],
          violations: ["repeated_failed_action"]
        };
      }
    }

    if (!this.config.allowedTools.includes(action.toolName)) {
      return {
        decision: "deny",
        reason: "tool_not_allowed",
        sources: ["policy"],
        violations: ["tool_not_allowed"]
      };
    }

    return {
      decision: "allow",
      reason: "tool_allowed",
      sources: ["policy"]
    };
  }
}
