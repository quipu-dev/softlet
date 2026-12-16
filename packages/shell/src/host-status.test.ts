import { describe, expect, it } from "vitest";
import { hostStatus } from "./host-status.js";

describe("hostStatus", () => {
  it("says nothing while everything is fine", () => {
    expect(hostStatus({ connected: true, now: 0 })).toEqual({ phase: "live" });
  });

  it("shows a dropped connection", () => {
    expect(hostStatus({ connected: false, now: 0 }).text).toContain("断开");
  });

  it("offers an in-place update after a rebuild and a refresh after a restart", () => {
    expect(hostStatus({ connected: true, stale: "apply", now: 0 })).toMatchObject({
      phase: "stale",
      action: "update",
      text: "界面已更新，可以就地更新"
    });
    expect(hostStatus({ connected: true, stale: "restart", now: 0 })).toMatchObject({
      phase: "stale",
      action: "reload"
    });
    expect(hostStatus({ connected: true, stale: "restart", now: 0 }).text).toContain("服务端已重启");
  });
});
