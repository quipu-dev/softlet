/**
 * The page's data carried across an in-place update.
 *
 * An in-place update imports a fresh entry chunk, so the new `App` is a new
 * component type and React remounts it. Without a carry-over the first render
 * of the new tree starts from empty state (no config, no transcript, no
 * sessions) and the floating shell would be the only thing on screen while
 * every fetch runs again. `globalThis` outlives the module graph, so the last
 * rendered data lives there and seeds the new `App`'s initial state; the
 * regular fetches then refresh it. Nothing here is persisted: a real reload
 * starts clean, which is what a reload is for.
 */
import type { Catalog, Config, Item, JobSummary, OutboxItem, SessionSummary, ToolImage } from "@softlet/shell";

export type PageFallback = { text: string; images?: ToolImage[]; sessionId: string };

export type PageSnapshot = {
  config?: Config;
  catalog?: Catalog;
  sessions: SessionSummary[];
  current: string;
  jobs: JobSummary[];
  jobForegroundSeconds: number;
  items: Item[];
  /** The prompt snapshot the items above start with, so a delta can merge. */
  head?: Item[];
  /** The last record seq the items above are authoritative up to. */
  cursor?: number;
  running?: boolean;
  outbox: OutboxItem[];
  fallback: PageFallback[];
};

const KEY = "__cellPageState";

function globals(): Record<string, unknown> {
  return globalThis as unknown as Record<string, unknown>;
}

/** The snapshot the previous page left, when there is a readable one. */
export function readPageCache(): Partial<PageSnapshot> | undefined {
  try {
    const value = globals()[KEY];
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Partial<PageSnapshot>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function writePageCache(snapshot: Partial<PageSnapshot>): void {
  try {
    globals()[KEY] = snapshot;
  } catch {
    // A frozen global only costs the next update its head start.
  }
}
