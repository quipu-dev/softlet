import { isDelegationAction } from "./delegation.js";
import type {
  Action,
  Agent,
  AgentContextState,
  AgentState,
  HostContext,
  JsonObject,
  PolicyDecision,
  ToolCallAction,
  ToolDescription
} from "./contracts.js";

export type PolicyInput = {
  action: Action;
  state: AgentState;
  agent?: Agent;
  host?: HostContext;
  mode?: string;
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

export type PolicyRule = {
  name: string;
  stage?: string;
  evaluate(input: PolicyInput): PolicyDecision | undefined | Promise<PolicyDecision | undefined>;
};

export type PolicyPipelineOptions = {
  rules: PolicyRule[];
  mode?: string;
};

export class PolicyPipeline implements PolicyManager {
  readonly #rules: PolicyRule[];
  readonly #mode?: string;

  constructor(options: PolicyPipelineOptions) {
    this.#rules = [...options.rules];
    this.#mode = options.mode;
  }

  async validate(input: PolicyInput): Promise<PolicyDecision> {
    const decisions: Array<{ rule: PolicyRule; decision: PolicyDecision }> = [];
    for (const rule of this.#rules) {
      const decision = await rule.evaluate(input);
      if (decision !== undefined) {
        decisions.push({ rule, decision });
      }
    }

    if (decisions.length === 0) {
      return {
        decision: "deny",
        reason: "no_policy_rule_matched",
        sources: ["policy"],
        violations: ["no_policy_rule_matched"]
      };
    }

    const selected = [...decisions].sort(
      (a, b) => decisionRank(b.decision) - decisionRank(a.decision)
    )[0]!;
    return withPolicyMetadata(
      selected.decision,
      selected.rule,
      decisions.map((item) => ({
        name: item.rule.name,
        stage: item.rule.stage,
        decision: item.decision.decision,
        reason: item.decision.reason
      })),
      input.mode ?? this.#mode
    );
  }
}

export type BasicPolicyConfig = {
  maxSteps: number;
  allowedTools: string[];
  requireApprovalForTools?: string[];
  maxFailures?: number;
  maxChildRuns?: number;
  maxDelegationDepth?: number;
  requireApprovalForDelegation?: boolean;
  repeatedActionThreshold?: number;
};

export type PermissionMode = "default" | "allow" | "deny" | "ask" | "auto" | "headless";

/**
 * Unattended risk verdict for a single action. `escalate` means the kernel
 * should fall back to human approval (or deny when no prompt is available);
 * `allow`/`deny` are auto-decided without a human. Returning `undefined` abstains
 * so the policy applies its mode fallback.
 */
export type RiskVerdict = "allow" | "deny" | "escalate";

export type PermissionPolicyConfig = BasicPolicyConfig & {
  mode?: PermissionMode;
  promptAvailable?: boolean;
  readOnlyTools?: string[];
  deniedTools?: string[];
  bypassImmuneApprovalTools?: string[];
  classifier?: (
    input: PolicyInput
  ) => PolicyDecision | undefined | Promise<PolicyDecision | undefined>;
  /**
   * Host-injected risk classifier for unattended `auto`/`headless` operation.
   * Lets agents run fully autonomously while remaining auditable: every decision
   * is attributed to `sources: ["classifier"]` and emitted as a policy_decision.
   * Only `escalate` (and destructive bypass-immune tools) reaches a human.
   */
  riskClassifier?: (
    input: PolicyInput
  ) => RiskVerdict | undefined | Promise<RiskVerdict | undefined>;
};

export class BasicPolicy implements PolicyManager {
  constructor(private readonly config: BasicPolicyConfig) {}

  async validate({ action, state }: PolicyInput): Promise<PolicyDecision> {
    if (action.type === "delegate") {
      return deny("delegate_not_supported", ["policy"]);
    }

    if (isDelegationAction(action)) {
      return delegationDecision(action, state, this.config);
    }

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

    if (this.config.requireApprovalForTools?.includes(action.toolName)) {
      return {
        decision: "require_approval",
        reason: "tool_requires_approval",
        sources: ["policy"],
        approvalRequest: {
          id: `approval-${action.id}`,
          action,
          reason: "tool_requires_approval",
          createdAt: action.createdAt
        }
      };
    }

    return {
      decision: "allow",
      reason: "tool_allowed",
      sources: ["policy"]
    };
  }
}

export class PermissionPolicy implements PolicyManager {
  readonly #config: PermissionPolicyConfig;

  constructor(config: PermissionPolicyConfig) {
    this.#config = {
      promptAvailable: true,
      ...config
    };
  }

  async validate(input: PolicyInput): Promise<PolicyDecision> {
    const { action, state } = input;
    const mode = normalizeMode(input.mode ?? this.#config.mode ?? "default");

    if (action.type === "delegate") {
      return withModeMetadata(deny("delegate_not_supported", ["policy"]), mode);
    }

    if (isDelegationAction(action)) {
      return withModeMetadata(delegationDecision(action, state, this.#config), mode);
    }

    if (action.type !== "tool_call") {
      return withModeMetadata(
        {
          decision: "allow",
          reason: "non_tool_action",
          sources: ["policy"]
        },
        mode
      );
    }

    const budget = budgetDecision(action, state, this.#config);
    if (budget !== undefined) {
      return withModeMetadata(budget, mode);
    }

    if (!this.#config.allowedTools.includes(action.toolName)) {
      return withModeMetadata(deny("tool_not_allowed", ["policy"]), mode);
    }

    if (this.#config.deniedTools?.includes(action.toolName)) {
      return withModeMetadata(deny("tool_explicitly_denied", ["policy"]), mode);
    }

    if (this.#config.bypassImmuneApprovalTools?.includes(action.toolName)) {
      return withModeMetadata(approval("bypass_immune_safety_approval", ["safety"], action), mode);
    }

    if (mode === "deny") {
      return withModeMetadata(deny("mode_denies_tools", ["policy"]), mode);
    }

    if (this.#config.requireApprovalForTools?.includes(action.toolName)) {
      return withModeMetadata(promptOrDeny("tool_requires_approval", action, this.#config), mode);
    }

    switch (mode) {
      case "ask":
        return withModeMetadata(promptOrDeny("mode_requires_approval", action, this.#config), mode);
      case "headless":
        if (isReadOnlyTool(action.toolName, this.#config)) {
          return withModeMetadata(
            {
              decision: "allow",
              reason: "headless_read_allowed",
              sources: ["policy"]
            },
            mode
          );
        }

        {
          const risk = await this.#riskDecision(input, action, mode);
          if (risk !== undefined) {
            return risk;
          }
        }

        return withModeMetadata(deny("headless_write_denied", ["policy"]), mode);
      case "allow":
        return withModeMetadata(
          {
            decision: "allow",
            reason: "mode_allows_tool",
            sources: ["policy"]
          },
          mode
        );
      case "auto": {
        if (isReadOnlyTool(action.toolName, this.#config)) {
          return withModeMetadata(
            {
              decision: "allow",
              reason: "auto_read_allowed",
              sources: ["classifier"]
            },
            mode
          );
        }

        const risk = await this.#riskDecision(input, action, mode);
        if (risk !== undefined) {
          return risk;
        }

        const classified = await this.#config.classifier?.(input);
        if (classified !== undefined) {
          return withModeMetadata(classified, mode);
        }

        return withModeMetadata(
          promptOrDeny("auto_write_requires_approval", action, this.#config),
          mode
        );
      }
      case "default":
        return withModeMetadata(
          {
            decision: "allow",
            reason: "tool_allowed",
            sources: ["policy"]
          },
          mode
        );
    }
  }

  async #riskDecision(
    input: PolicyInput,
    action: Extract<Action, { type: "tool_call" }>,
    mode: PermissionMode
  ): Promise<PolicyDecision | undefined> {
    const verdict = await this.#config.riskClassifier?.(input);
    if (verdict === undefined) {
      return undefined;
    }

    switch (verdict) {
      case "allow":
        return withModeMetadata(
          { decision: "allow", reason: "classifier_allowed", sources: ["classifier"] },
          mode
        );
      case "deny":
        return withModeMetadata(deny("classifier_denied", ["classifier"]), mode);
      case "escalate":
        return withModeMetadata(
          this.#config.promptAvailable === false
            ? deny("approval_prompt_unavailable", ["classifier"])
            : approval("risk_escalated", ["classifier"], action),
          mode
        );
    }
  }
}

export type RuleBasedRiskClassifierConfig = {
  allowTools?: string[];
  denyTools?: string[];
  escalateTools?: string[];
  /** Verdict for tools in none of the lists. Omit to abstain (undefined). */
  default?: RiskVerdict;
};

/**
 * Deterministic, dependency-free reference `riskClassifier`. Routes a tool_call
 * to a verdict by tool name (deny > escalate > allow precedence), falling back
 * to `default` (or abstaining) for unlisted tools. Hosts can replace this with
 * an LLM- or risk-engine-backed classifier of the same shape.
 */
export function createRuleBasedRiskClassifier(
  config: RuleBasedRiskClassifierConfig
): (input: PolicyInput) => RiskVerdict | undefined {
  const allowSet = new Set(config.allowTools ?? []);
  const denySet = new Set(config.denyTools ?? []);
  const escalateSet = new Set(config.escalateTools ?? []);

  return (input: PolicyInput): RiskVerdict | undefined => {
    if (input.action.type !== "tool_call") {
      return undefined;
    }

    const name = input.action.toolName;
    if (denySet.has(name)) {
      return "deny";
    }
    if (escalateSet.has(name)) {
      return "escalate";
    }
    if (allowSet.has(name)) {
      return "allow";
    }

    return config.default;
  };
}

function decisionRank(decision: PolicyDecision): number {
  switch (decision.decision) {
    case "stop":
      return 4;
    case "deny":
      return 3;
    case "require_approval":
      return 2;
    case "allow":
      return 1;
  }
}

function withPolicyMetadata(
  decision: PolicyDecision,
  selectedRule: PolicyRule,
  matchedRules: Array<{
    name: string;
    stage?: string;
    decision: PolicyDecision["decision"];
    reason: string;
  }>,
  mode: string | undefined
): PolicyDecision {
  const policy: JsonObject = {
    selectedRule: selectedRule.name,
    matchedRules: matchedRules.map((rule) => {
      const item: JsonObject = {
        name: rule.name,
        decision: rule.decision,
        reason: rule.reason
      };
      if (rule.stage !== undefined) {
        item.stage = rule.stage;
      }

      return item;
    })
  };
  if (mode !== undefined) {
    policy.mode = mode;
  }
  if (selectedRule.stage !== undefined) {
    policy.selectedStage = selectedRule.stage;
  }

  return {
    ...decision,
    metadata: {
      ...decision.metadata,
      policy
    }
  };
}

function normalizeMode(mode: string): PermissionMode {
  switch (mode) {
    case "allow":
    case "deny":
    case "ask":
    case "auto":
    case "headless":
    case "default":
      return mode;
    default:
      return "default";
  }
}

function budgetDecision(
  action: Action,
  state: AgentState,
  config: BasicPolicyConfig
): PolicyDecision | undefined {
  if (!consumesStep(action)) {
    return undefined;
  }

  if (state.step >= config.maxSteps) {
    return {
      decision: "stop",
      reason: "max_steps_reached",
      sources: ["budget"]
    };
  }

  if (config.maxFailures !== undefined && state.failureCount >= config.maxFailures) {
    return {
      decision: "stop",
      reason: "max_failures_reached",
      sources: ["budget"]
    };
  }

  return undefined;
}

function delegationDecision(
  action: Extract<Action, { type: "spawn_subagent" | "join_subagent" | "cancel_subagent" }>,
  state: AgentState,
  config: BasicPolicyConfig
): PolicyDecision {
  const budget = budgetDecision(action, state, config);
  if (budget !== undefined) {
    return budget;
  }

  if (action.type === "spawn_subagent") {
    if (config.maxChildRuns !== undefined && priorSpawnCount(state) >= config.maxChildRuns) {
      return deny("max_child_runs_reached", ["budget"]);
    }

    if (
      config.maxDelegationDepth !== undefined &&
      delegationDepth(state) >= config.maxDelegationDepth
    ) {
      return deny("max_delegation_depth_reached", ["budget"]);
    }

    const disallowedTools = action.subagent.tools.filter(
      (toolName) => !config.allowedTools.includes(toolName)
    );
    if (disallowedTools.length > 0) {
      return {
        decision: "deny",
        reason: "delegation_tool_not_allowed",
        sources: ["policy"],
        violations: disallowedTools.map((toolName) => `delegation_tool_not_allowed:${toolName}`)
      };
    }

    if (config.requireApprovalForDelegation === true) {
      return approval("delegation_requires_approval", ["policy"], action);
    }
  }

  return {
    decision: "allow",
    reason: "delegation_allowed",
    sources: ["policy"]
  };
}

function deny(reason: string, sources: string[]): PolicyDecision {
  return {
    decision: "deny",
    reason,
    sources,
    violations: [reason]
  };
}

function approval(reason: string, sources: string[], action: Action): PolicyDecision {
  return {
    decision: "require_approval",
    reason,
    sources,
    approvalRequest: {
      id: `approval-${action.id}`,
      action,
      reason,
      createdAt: action.createdAt
    }
  };
}

function promptOrDeny(
  reason: string,
  action: Extract<Action, { type: "tool_call" }>,
  config: PermissionPolicyConfig
): PolicyDecision {
  if (config.promptAvailable === false) {
    return deny("approval_prompt_unavailable", ["policy"]);
  }

  return approval(reason, ["policy"], action);
}

function isReadOnlyTool(toolName: string, config: PermissionPolicyConfig): boolean {
  return config.readOnlyTools?.includes(toolName) ?? false;
}

function consumesStep(action: Action): boolean {
  return action.type === "tool_call" || isDelegationAction(action);
}

function priorSpawnCount(state: AgentState): number {
  return state.actions.filter((action) => action.type === "spawn_subagent").length;
}

function delegationDepth(state: AgentState): number {
  const direct = state.variables.delegationDepth;
  if (typeof direct === "number" && Number.isFinite(direct)) {
    return direct;
  }

  const nested = state.variables.delegation;
  if (
    nested !== null &&
    typeof nested === "object" &&
    !Array.isArray(nested) &&
    typeof nested.depth === "number" &&
    Number.isFinite(nested.depth)
  ) {
    return nested.depth;
  }

  return 0;
}

function withModeMetadata(decision: PolicyDecision, mode: PermissionMode): PolicyDecision {
  return {
    ...decision,
    metadata: {
      ...decision.metadata,
      policy: {
        ...(isJsonObject(decision.metadata?.policy) ? decision.metadata.policy : {}),
        mode
      }
    }
  };
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Sensible severity-tiered policy for the agentic era, aligned with the
 * industry five-level action-tier model: low-risk reversible actions run with
 * logging, higher-risk ones gate on human approval. Maps a tool's declared
 * `sideEffectLevel` to a decision, with per-tool overrides. Unknown tools are
 * denied (fail closed); non-tool actions default to allow. Also implements
 * {@link PolicyManager.filterTools} so a host can additionally hide
 * approval-gated tools from the planner when desired.
 */
export type TierDecision = "allow" | "deny" | "require_approval";

export type TieredPolicyOptions = {
  /** Resolves a tool name to its sideEffectLevel (typically a ToolRegistry). */
  describeTools: (names?: string[]) => ToolDescription[];
  /** sideEffectLevel → decision. Default: none/read allow, write/destructive require_approval. */
  tiers?: Partial<Record<ToolDescription["sideEffectLevel"], TierDecision>>;
  /** Per-tool overrides by tool name (win over tiers). */
  overrides?: Record<string, TierDecision>;
  /** Decision for non-tool actions (thought/final_answer/…). Default "allow". */
  nonToolActions?: TierDecision;
};

const DEFAULT_TIERS: Record<ToolDescription["sideEffectLevel"], TierDecision> = {
  none: "allow",
  read: "allow",
  write: "require_approval",
  destructive: "require_approval"
};

export function createTieredPolicy(options: TieredPolicyOptions): PolicyManager {
  const tiers = { ...DEFAULT_TIERS, ...(options.tiers ?? {}) };
  const overrides = options.overrides ?? {};
  const nonTool = options.nonToolActions ?? "allow";

  const decisionFor = (toolName: string): { verdict: TierDecision; found: boolean } => {
    const [described] = options.describeTools([toolName]);
    if (described === undefined) {
      return { verdict: "deny", found: false };
    }
    return { verdict: overrides[toolName] ?? tiers[described.sideEffectLevel], found: true };
  };

  const toDecision = (verdict: TierDecision, action: Action, found: boolean): PolicyDecision => {
    if (verdict === "allow") {
      return { decision: "allow", reason: "tier_allow", sources: ["tiered_policy"] };
    }
    if (verdict === "require_approval") {
      return {
        decision: "require_approval",
        reason: "tier_requires_approval",
        sources: ["tiered_policy"],
        approvalRequest: {
          id: `approval-${action.id}`,
          action,
          reason: "tier_requires_approval",
          createdAt: action.createdAt
        }
      };
    }
    return {
      decision: "deny",
      reason: found ? "tier_deny" : "tool_not_found",
      sources: ["tiered_policy"],
      violations: [found ? "tier_deny" : "tool_not_found"]
    };
  };

  return {
    async validate(input: PolicyInput): Promise<PolicyDecision> {
      if (input.action.type !== "tool_call") {
        return toDecision(nonTool, input.action, true);
      }
      const { verdict, found } = decisionFor((input.action as ToolCallAction).toolName);
      return toDecision(verdict, input.action, found);
    },
    filterTools(tools: ToolDescription[]): ToolDescription[] {
      // Hide tools this policy would outright deny; keep allow + approval-gated
      // (the model can still request them, the host renders the approval).
      return tools.filter((tool) => {
        const verdict = overrides[tool.name] ?? tiers[tool.sideEffectLevel];
        return verdict !== "deny";
      });
    }
  };
}
