import { describe, expect, it } from "vitest";
import { groupByDay } from "./blocks.js";

function dayOffset(days: number): string {
  return new Date(Date.UTC(2026, 10, 1 + days, 12)).toISOString();
}

function rows(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    at: dayOffset(index),
    reps: 1
  }));
}

describe("chart buckets", () => {
  it("keeps one bar per day inside rangeDays", () => {
    expect(groupByDay(rows(30), "at", "reps", 30)).toHaveLength(30);
  });

  it("clamps to the requested window", () => {
    const buckets = groupByDay(rows(30), "at", "reps", 7);
    expect(buckets).toHaveLength(7);
    expect(buckets.at(-1)?.label).toBe("2026-11-30");
  });
});
