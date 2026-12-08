/**
 * One status for the whole shell.
 *
 * Everything the host has to say to the reader — rebuilding, restarting, a
 * dropped connection, a page that is older than the software — collapses into
 * this single value. The ball shows its colour, the panel shows its sentence,
 * and no other surface gets to invent a second banner.
 */
import type { StaleReason } from "./stale.js";

export type HostPhase = "live" | "restarting" | "offline" | "stale";

export type HostStatus = {
  phase: HostPhase;
  /** One sentence for the panel; absent when there is nothing to say. */
  text?: string;
  /** The one action the reader may take, when there is one. */
  action?: "reload";
};

/** How long a requested restart may take before it counts as "did not come back". */
export const RESTART_GRACE_MS = 30_000;

export type HostStatusInput = {
  /** The last poll reached the host. */
  connected: boolean;
  /** When the reader asked for a restart; undefined until then. */
  restartingSince?: number;
  stale?: StaleReason;
  now: number;
  graceMs?: number;
};

export function hostStatus(input: HostStatusInput): HostStatus {
  const grace = input.graceMs ?? RESTART_GRACE_MS;

  if (input.restartingSince !== undefined) {
    if (input.now - input.restartingSince <= grace) {
      return { phase: "restarting", text: "正在重建并重启…" };
    }
    return {
      phase: "offline",
      text: input.connected
        ? "这次重启没有生效，服务还在上一代。"
        : "重启之后没有回来。可以看看 .softlet/run.log。"
    };
  }

  if (!input.connected) {
    // A dropped poll is not a restart; the boot id decides that.
    return { phase: "offline", text: "连接断开，正在重试…" };
  }

  if (input.stale !== undefined) {
    return {
      phase: "stale",
      action: "reload",
      text: input.stale === "restart" ? "服务端已重启，这一页需要刷新" : "界面已更新，刷新后生效"
    };
  }

  return { phase: "live" };
}
