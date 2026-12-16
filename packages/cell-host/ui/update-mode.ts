/**
 * Whether a page can update itself to the assets the host now serves.
 *
 * Kept apart from `hot.ts` (which touches the DOM and React) so the decision
 * is a pure function with its own tests: `hot` replaces modules in place,
 * `reload` is the fallback when the shared vendor chunk changed and a second
 * React would otherwise appear, `none` means the page already runs this build.
 */
import type { UiAssets } from "./api.js";

function sameCss(left: string[] | undefined, right: string[] | undefined): boolean {
  const a = left ?? [];
  const b = right ?? [];
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export type UpdateMode = "none" | "hot" | "reload";

export function updateMode(current: UiAssets | undefined, next: UiAssets): UpdateMode {
  if (next.entry === undefined) return "reload";
  if (current === undefined) return "none";
  if (current.entry === next.entry && sameCss(current.css, next.css)) return "none";
  if (current.vendor !== next.vendor) return "reload";
  return "hot";
}
