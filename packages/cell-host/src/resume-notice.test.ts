import { describe, expect, it } from "vitest";
import { resumeNotice } from "./resume-notice.js";

describe("resume notice", () => {
  it("says a forced restart is expected and already finished", () => {
    const notice = resumeNotice({ reason: "restart", mode: "force", attempt: 1, limit: 8, hasDraft: false });
    expect(notice).toContain("重启已完成");
    expect(notice).toContain("不要再发一次");
    expect(notice).toContain("第 1 次强制续跑（最多 8 次）");
    expect(notice).toContain("继续这个回合");
    expect(notice).not.toContain("接着把上一段写完");
  });

  it("asks for the half-written text when there is a draft", () => {
    const notice = resumeNotice({ reason: "restart", mode: "auto", attempt: 1, limit: 2, hasDraft: true });
    expect(notice).toContain("宿主重启");
    expect(notice).toContain("第 1 次自动续跑（最多 2 次）");
    expect(notice).toContain("接着把上一段写完");
    expect(notice).toContain("不要重复已经写过的内容");
  });

  it("does not blame the turn for a crash", () => {
    const notice = resumeNotice({ reason: "crash", mode: "auto", attempt: 2, limit: 2, hasDraft: false });
    expect(notice).toContain("意外退出");
    expect(notice).toContain("不是你上一条命令的结果");
    expect(notice).toContain("这是最后一次");
    expect(notice).not.toContain("重启已完成");
  });

  it("names a reader's stop and a reader's continuation", () => {
    const notice = resumeNotice({ reason: "user", mode: "manual", hasDraft: true });
    expect(notice).toContain("被用户停止");
    expect(notice).toContain("用户要求继续");
    expect(notice).not.toContain("自动续跑");
    expect(notice).toContain("接着把上一段写完");
  });

  it("says when a manual resume follows a spent budget", () => {
    const notice = resumeNotice({ reason: "limit", mode: "manual", budget: "force", limit: 8, hasDraft: false });
    expect(notice).toContain("强制续跑已达到上限（8 次）");
    expect(notice).toContain("由用户手动继续");
  });

  it("says a hot replacement handed the turn to the new code", () => {
    const notice = resumeNotice({ reason: "reload", mode: "reload", attempt: 1, hasDraft: false });
    expect(notice).toContain("代码热替换");
    expect(notice).toContain("新代码已经接替");
    expect(notice).toContain("第 1 次热替换续跑");
    expect(notice).toContain("继续这个回合");
  });

  it("does not claim a reason it does not know", () => {
    const notice = resumeNotice({ reason: "unknown", mode: "auto", hasDraft: false });
    expect(notice).toContain("上一轮被中断");
    expect(notice).not.toContain("重启");
    expect(notice).not.toContain("崩溃");
  });
});
