import { describe, expect, it } from "vitest";
import { deriveGoals, openGoalCount, type Action } from "../index.js";

describe("goal projection memoization", () => {
  it("incremental fold over a growing shared-prefix history matches a full scan", () => {
    const push = (id: string, parentGoalId?: string): Action => ({
      id,
      type: "push_goal",
      goal: `goal ${id}`,
      createdAt: "2026-06-28T00:00:00.000Z",
      ...(parentGoalId === undefined ? {} : { parentGoalId })
    });
    const complete = (id: string, goalId: string): Action => ({
      id,
      type: "complete_goal",
      goalId,
      createdAt: "2026-06-28T00:00:00.000Z"
    });
    const thought = (id: string): Action => ({
      id,
      type: "thought",
      content: "thinking",
      createdAt: "2026-06-28T00:00:00.000Z"
    });

    // Grow the history one action at a time the way the runtime does
    // ([...prev, action]) so the incremental fold path is exercised, and
    // compare against a fresh full-scan on an unshared copy each round.
    let history: Action[] = [];
    const steps: Action[] = [
      push("g1"),
      thought("t1"),
      push("g2", "g1"),
      complete("c1", "g1"),
      thought("t2"),
      push("g3"),
      complete("c2", "g3")
    ];
    for (const step of steps) {
      history = [...history, step];
      const incremental = deriveGoals(history);
      const fullScan = deriveGoals(history.map((action) => ({ ...action })));
      expect(incremental).toEqual(fullScan);
      expect(openGoalCount(history)).toBe(fullScan.filter((g) => g.status === "open").length);
    }

    // Mutating a returned frame must not poison the memoized projection.
    const frames = deriveGoals(history);
    frames[0]!.status = "completed";
    expect(deriveGoals(history)[0]!.status).toBe(deriveGoals([...history])[0]!.status);
  });
});
