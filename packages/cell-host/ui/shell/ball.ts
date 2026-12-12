import { formatTokens, type ContextUsage } from "../usage.js";

/**
 * What the ball shows in the middle while the host is healthy.
 *
 * A percentage is the normal reading because it answers "how full is the
 * window". When the routed model declares no capacity there is no percentage
 * to show, so the newest prompt's token count is the honest fallback. Before
 * the first usage sample there is nothing to read.
 */
export function contextReadout(context: ContextUsage | undefined): string {
  if (context === undefined) return "—";
  if (context.percent !== undefined) return `${Math.round(context.percent)}%`;
  return formatTokens(context.used);
}
