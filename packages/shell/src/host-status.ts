/**
 * One status for the whole shell.
 *
 * Everything the host has to say to the reader — a dropped connection, a page
 * that is older than the software — collapses into this single value. The ball
 * shows its colour, the panel shows its sentence, and no other surface gets to
 * invent a second banner.
 */
import type { StaleReason } from "./stale.js";

export type HostPhase = "live" | "offline" | "stale";

export type HostStatus = {
  phase: HostPhase;
  /** One sentence for the panel; absent when there is nothing to say. */
  text?: string;
  /**
   * The one action the reader may take, when there is one: `update` swaps the
   * page's modules in place; `reload` is the fallback for a new process, where
   * the page cannot know what the old code still expects.
   */
  action?: "update" | "reload";
};

export type HostStatusInput = {
  /** The last poll reached the host. */
  connected: boolean;
  stale?: StaleReason;
  now: number;
};

export function hostStatus(input: HostStatusInput): HostStatus {
  if (!input.connected) {
    // A dropped poll is not a restart; the boot id decides that.
    return { phase: "offline", text: "连接断开，正在重试…" };
  }

  if (input.stale !== undefined) {
    return {
      phase: "stale",
      action: input.stale === "restart" ? "reload" : "update",
      text: input.stale === "restart" ? "服务端已重启，这一页需要刷新" : "界面已更新，可以就地更新"
    };
  }

  return { phase: "live" };
}
