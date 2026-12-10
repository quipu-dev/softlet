import { describe, expect, it } from "vitest";
import type { SessionSummary } from "./api.js";
import { unreadableNotice } from "./sessions.js";

const sessions: SessionSummary[] = [
  { id: "sess-mxhbzn7u-ca8e", state: "ok", title: "加一个仓库面板", createdAt: 1, records: 12 },
  { id: "sess-mxhbugmy-8cn8", state: "ok", title: "Search the vault", createdAt: 2, records: 3 },
  { id: "sess-mxh8wd22-4hqb", state: "ok", createdAt: 3, records: 0 }
];

describe("unreadable sessions", () => {
  it("says nothing when every session is readable", () => {
    expect(unreadableNotice(sessions)).toBeUndefined();
  });

  it("reports the count, and offers no action", () => {
    const notice = unreadableNotice([
      ...sessions,
      { id: "sess-unknown", state: "unreadable-format", format: "2099-01-01.1", createdAt: 4 }
    ]);
    expect(notice).toBe("1 个会话的文件本版本读不了：未打开，也未修改。");
    // The notice describes state; conversion is not something the host can promise.
    expect(notice).not.toMatch(/迁移|升级|恢复|修复/);
  });
});
