import { describe, expect, it } from "vitest";
import { hostStatus, RESTART_GRACE_MS } from "./host-status.js";

describe("hostStatus", () => {
  it("says nothing while everything is fine", () => {
    expect(hostStatus({ connected: true, now: 0 })).toEqual({ phase: "live" });
  });

  it("prefers a requested restart over a dropped poll", () => {
    expect(hostStatus({ connected: false, restartingSince: 1000, now: 2000 }).text).toContain("重启");
  });

  it("gives up on a restart after the grace period", () => {
    const status = hostStatus({
      connected: false,
      restartingSince: 1000,
      now: 1000 + RESTART_GRACE_MS + 1
    });
    expect(status.phase).toBe("offline");
    expect(status.text).not.toContain("正在");
  });

  it("distinguishes a restart that did nothing from one that died", () => {
    const dead = hostStatus({ connected: false, restartingSince: 0, now: RESTART_GRACE_MS + 1 });
    const alive = hostStatus({ connected: true, restartingSince: 0, now: RESTART_GRACE_MS + 1 });
    expect(alive.text).not.toBe(dead.text);
  });

  it("shows a dropped connection with no restart in flight", () => {
    expect(hostStatus({ connected: false, now: 0 }).text).toContain("断开");
  });

  it("turns a stale page into a reload", () => {
    expect(hostStatus({ connected: true, stale: "apply", now: 0 })).toMatchObject({
      phase: "stale",
      action: "reload",
      text: "界面已更新，刷新后生效"
    });
    expect(hostStatus({ connected: true, stale: "restart", now: 0 }).text).toContain("服务端已重启");
  });
});
