import { describe, expect, it } from "vitest";
import type { Item } from "./types.js";
import { cacheHitRate, contextUsage, emptyTotals, formatExact, formatTokens, usageTotals } from "./usage.js";

function sample(fields: Record<string, number | boolean>): Item {
  return { kind: "usage", time: 0, ...fields } as Item;
}

describe("usage totals", () => {
  it("sums every call of a turn instead of taking the first", () => {
    const totals = usageTotals([sample({ input: 1_000, output: 10 }), sample({ input: 2_000, output: 20 }), sample({ input: 4_000, output: 30 })]);
    expect(totals.calls).toBe(3);
    expect(totals.prompt).toBe(7_000);
    expect(totals.output).toBe(60);
    expect(totals.total).toBe(7_060);
  });

  it("keeps the cache readings over the calls that reported them", () => {
    const totals = usageTotals([
      // Reported before the meter existed: prompt only, no cache buckets.
      sample({ input: 50_000, output: 100 }),
      sample({ input: 10_000, output: 500, cacheRead: 9_000, uncached: 1_000 }),
      sample({ input: 12_000, output: 300, cacheRead: 11_000, uncached: 1_000 })
    ]);
    expect(totals.calls).toBe(3);
    expect(totals.total).toBe(72_900);
    expect(totals.cachedCalls).toBe(2);
    expect(totals.uncached).toBe(2_000);
    expect(totals.cacheRead).toBe(20_000);
    // The unmetered call must not drag the hit rate down.
    expect(cacheHitRate(totals)).toBeCloseTo(90.9, 1);
  });

  it("derives uncached input when the provider only reported a hit count", () => {
    const totals = usageTotals([sample({ input: 10_000, output: 100, cacheRead: 8_000 })]);
    expect(totals.uncached).toBe(2_000);
    expect(totals.total).toBe(10_100);
  });

  it("ignores items that are not usage", () => {
    const totals = usageTotals([
      { kind: "user", text: "hi", time: 1 },
      { kind: "assistant", text: "hello", time: 2 },
      sample({ input: 10, output: 20 })
    ]);
    expect(totals.calls).toBe(1);
    expect(totals.total).toBe(30);
  });

  it("counts estimated samples without dropping them from the bill", () => {
    const totals = usageTotals([
      sample({ input: 4_000, output: 100, estimated: true }),
      sample({ input: 1_000, output: 50 })
    ]);
    expect(totals.calls).toBe(2);
    expect(totals.estimatedCalls).toBe(1);
    expect(totals.total).toBe(5_150);
  });

  it("is empty for an empty transcript", () => {
    expect(usageTotals([])).toEqual(emptyTotals());
    expect(cacheHitRate(usageTotals([]))).toBeUndefined();
  });
});

describe("cache hit rate", () => {
  it("is undefined when no call carried cache buckets", () => {
    expect(cacheHitRate(usageTotals([sample({ input: 100, output: 10 })]))).toBeUndefined();
  });

  it("never rounds a partial hit up to 100", () => {
    const rate = cacheHitRate(usageTotals([sample({ input: 1_000_000, output: 100, cacheRead: 999_999, uncached: 1 })]));
    expect(rate).toBe(99.9);
  });

  it("reports a full hit as 100", () => {
    const rate = cacheHitRate(usageTotals([sample({ input: 5_000, output: 100, cacheRead: 5_000, uncached: 0 })]));
    expect(rate).toBe(100);
  });
});

describe("context usage", () => {
  it("reads the newest request, not the sum", () => {
    const usage = contextUsage([sample({ input: 2_000, output: 10 }), sample({ input: 101_252, output: 20 })], 128_000);
    expect(usage?.used).toBe(101_252);
    expect(usage?.percent).toBe(79.1);
  });

  it("reports the prompt size without a share when the window is undeclared", () => {
    expect(contextUsage([sample({ input: 2_000, output: 10 })])).toEqual({ used: 2_000 });
  });

  it("is undefined before any request reported usage", () => {
    expect(contextUsage([{ kind: "user", text: "hi" }], 128_000)).toBeUndefined();
  });

  it("caps at 100 percent", () => {
    expect(contextUsage([sample({ input: 300_000, output: 10 })], 128_000)?.percent).toBe(100);
  });
});

describe("formatting", () => {
  it("compacts counts", () => {
    expect(formatTokens(517)).toBe("517");
    expect(formatTokens(12_200)).toBe("12.2K");
    expect(formatTokens(1_234_567)).toBe("1.2M");
  });

  it("groups exact counts", () => {
    expect(formatExact(101_252)).toBe("101 252");
    expect(formatExact(999)).toBe("999");
  });
});
