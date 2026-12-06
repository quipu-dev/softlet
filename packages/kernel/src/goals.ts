import type { Action, GoalFrame } from "./contracts.js";

/**
 * Derive the goal stack from the recorded action history. Goals are never stored
 * on AgentState; they are a pure projection of `push_goal`/`complete_goal`
 * actions, so replay reconstructs them identically and `state.variables` stays
 * free of bookkeeping.
 *
 * The projection is memoized incrementally: action elements are immutable and
 * shared across state snapshots, so a round that appends one action folds it
 * onto the previous round's projection (O(goals)) instead of rescanning the
 * whole history (O(actions) per round, O(N²) per run). Cache keys are the
 * array's last element + length, held weakly so ended runs are collectable.
 */
type GoalProjection = {
  length: number;
  /**
   * The history's first action — guards against two different histories that
   * happen to share the same last element and length.
   */
  first: Action | undefined;
  goals: Map<string, GoalFrame>;
  order: string[];
};

const projectionMemo = new WeakMap<Action, GoalProjection>();

export function deriveGoals(actions: Action[]): GoalFrame[] {
  const projection = projectGoals(actions);
  // Hand out copies — callers must not be able to mutate the memoized frames.
  return projection.order.map((id) => ({ ...projection.goals.get(id)! }));
}

/** Count of currently-open (uncompleted) goals — the depth bounded by RunBudget.maxGoalDepth. */
export function openGoalCount(actions: Action[]): number {
  const projection = projectGoals(actions);
  let open = 0;
  for (const goal of projection.goals.values()) {
    if (goal.status === "open") {
      open += 1;
    }
  }
  return open;
}

function projectGoals(actions: Action[]): GoalProjection {
  const last = actions[actions.length - 1];
  if (last === undefined) {
    return { length: 0, first: undefined, goals: new Map(), order: [] };
  }
  const first = actions[0];
  const cached = projectionMemo.get(last);
  if (cached !== undefined && cached.length === actions.length && cached.first === first) {
    return cached;
  }

  let projection: GoalProjection | undefined;
  if (actions.length > 1) {
    const previous = projectionMemo.get(actions[actions.length - 2]!);
    if (
      previous !== undefined &&
      previous.length === actions.length - 1 &&
      previous.first === first
    ) {
      projection = {
        length: actions.length,
        first,
        goals: cloneGoals(previous.goals),
        order: [...previous.order]
      };
      foldGoal(projection, last);
    }
  }
  if (projection === undefined) {
    projection = { length: actions.length, first, goals: new Map(), order: [] };
    for (const action of actions) {
      foldGoal(projection, action);
    }
  }
  projectionMemo.set(last, projection);
  return projection;
}

function foldGoal(projection: GoalProjection, action: Action): void {
  if (action.type === "push_goal") {
    if (!projection.goals.has(action.id)) {
      projection.order.push(action.id);
    }
    projection.goals.set(action.id, {
      id: action.id,
      statement: action.goal,
      status: "open",
      ...(action.parentGoalId !== undefined ? { parentGoalId: action.parentGoalId } : {})
    });
  } else if (action.type === "complete_goal") {
    const goal = projection.goals.get(action.goalId);
    if (goal !== undefined) {
      goal.status = "completed";
    }
  }
}

function cloneGoals(goals: Map<string, GoalFrame>): Map<string, GoalFrame> {
  const copy = new Map<string, GoalFrame>();
  for (const [id, goal] of goals) {
    copy.set(id, { ...goal });
  }
  return copy;
}
