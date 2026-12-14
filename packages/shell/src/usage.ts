/**
 * Usage projection for the shell's footer bar.
 *
 * The provider reports one sample per model call; a turn is many calls, and
 * every call re-sends the whole prompt, so the numbers worth showing are
 * cumulative. Three questions, three readings:
 *
 * - billed: every reported prompt plus every reported output;
 * - cache: how much of the prompt traffic the provider served from cache;
 * - context: how full the window is, read from the newest request's prompt.
 *
 * Cache buckets are optional at the source, so they are summed only over the
 * calls that carried them and never mixed with calls that did not: a session
 * half-measured before the meter existed would otherwise report a hit rate
 * made of nothing but the fallback.
 */
import type { Item, UsageNumbers } from "./types.js";

export type UsageTotals = {
  /** Model calls that reported usage. */
  calls: number;
  /** Prompt tokens across every call, cache traffic included. */
  prompt: number;
  /** Completion tokens, reasoning included. */
  output: number;
  /** The reasoning subset of `output`. */
  reasoning: number;
  /** Billed total: every prompt plus every completion. */
  total: number;
  /** Calls whose sample was estimated by the adapter, not reported by the provider. */
  estimatedCalls: number;
  /** Calls that reported the cache buckets; the cache readings cover only these. */
  cachedCalls: number;
  /** Prompt tokens billed at the uncached rate, over `cachedCalls`. */
  uncached: number;
  /** Prompt tokens served from the provider cache, over `cachedCalls`. */
  cacheRead: number;
  /** Prompt tokens written to the provider cache, over `cachedCalls`. */
  cacheWrite: number;
};

export type ContextUsage = {
  /** Prompt tokens of the newest reported request. */
  used: number;
  /** Capacity of the routed model, when declared. */
  window?: number;
  /** Share of the window used, 0–100, when the capacity is known. */
  percent?: number;
};

export function emptyTotals(): UsageTotals {
  return {
    calls: 0,
    estimatedCalls: 0,
    prompt: 0,
    output: 0,
    reasoning: 0,
    total: 0,
    cachedCalls: 0,
    uncached: 0,
    cacheRead: 0,
    cacheWrite: 0
  };
}

/** Did this sample carry cache buckets at all? */
function hasCache(sample: UsageNumbers): boolean {
  return sample.cacheRead !== undefined || sample.cacheWrite !== undefined || sample.uncached !== undefined;
}

/**
 * Uncached prompt of one sample. A provider that reports the prompt total and
 * the cached part implies the rest.
 */
function uncachedOf(sample: UsageNumbers): number {
  if (sample.uncached !== undefined) return sample.uncached;
  return Math.max(0, (sample.input ?? 0) - (sample.cacheRead ?? 0) - (sample.cacheWrite ?? 0));
}

/** Fold every usage item in the transcript into one cumulative reading. */
export function usageTotals(items: readonly Item[]): UsageTotals {
  const totals = emptyTotals();
  for (const item of items) {
    if (item.kind !== "usage") continue;
    totals.calls += 1;
    if (item.estimated === true) totals.estimatedCalls += 1;
    totals.prompt += item.input ?? 0;
    totals.output += item.output ?? 0;
    totals.reasoning += item.reasoning ?? 0;
    if (!hasCache(item)) continue;
    totals.cachedCalls += 1;
    totals.uncached += uncachedOf(item);
    totals.cacheRead += item.cacheRead ?? 0;
    totals.cacheWrite += item.cacheWrite ?? 0;
  }
  totals.total = totals.prompt + totals.output;
  return totals;
}

/**
 * Cache-hit share of the reported prompt traffic, 0–100, or undefined when no
 * call reported cache buckets. A partial hit never rounds up to 100.
 */
export function cacheHitRate(totals: UsageTotals): number | undefined {
  if (totals.cachedCalls === 0) return undefined;
  const prompt = totals.uncached + totals.cacheRead + totals.cacheWrite;
  if (prompt === 0) return undefined;
  const rate = (totals.cacheRead / prompt) * 100;
  return rate >= 100 ? 100 : Math.floor(rate * 10) / 10;
}

/**
 * How full the context window is, read from the newest reported request:
 * the last prompt is exactly what the next request will re-send.
 */
export function contextUsage(items: readonly Item[], window?: number): ContextUsage | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item === undefined || item.kind !== "usage" || item.input === undefined) continue;
    if (window === undefined || window <= 0) return { used: item.input };
    return { used: item.input, window, percent: Math.min(100, Math.round((item.input / window) * 1000) / 10) };
  }
  return undefined;
}

/** 517 / 12.2K / 1.2M — compact enough for a 420px footer. */
export function formatTokens(value: number): string {
  if (value < 1_000) return String(value);
  if (value < 1_000_000) {
    const rounded = trim(value / 1_000);
    return rounded === "1000" ? "1M" : `${rounded}K`;
  }
  return `${trim(value / 1_000_000)}M`;
}

function trim(value: number): string {
  return value >= 100 ? String(Math.round(value)) : String(Math.round(value * 10) / 10);
}

/** Exact count with digit grouping, for the expanded footer. */
export function formatExact(value: number): string {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}
