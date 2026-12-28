import { describe, expect, it } from "vitest";
import type { SessionSummary } from "./types.js";
import { filterSessions, unreadableNotice } from "./sessions.js";

const sessions: SessionSummary[] = [
  { id: "sess-mxhbzn7u-ca8e", state: "ok", title: "加一个仓库面板", createdAt: 1, records: 12 },
  { id: "sess-mxhbugmy-8cn8", state: "ok", title: "Search the vault", createdAt: 2, records: 3 },
  { id: "sess-mxh8wd22-4hqb", state: "ok", createdAt: 3, records: 0 }
];

describe("session search", () => {
  it("keeps everything when the field is empty or blank", () => {
    expect(filterSessions(sessions, "")).toHaveLength(3);
    expect(filterSessions(sessions, "   ")).toHaveLength(3);
  });

  it("matches the title, ignoring case", () => {
    expect(filterSessions(sessions, "仓库").map((session) => session.id)).toEqual(["sess-mxhbzn7u-ca8e"]);
    expect(filterSessions(sessions, "search").map((session) => session.id)).toEqual(["sess-mxhbugmy-8cn8"]);
  });

  it("matches the id, so a session without a title is still findable", () => {
    expect(filterSessions(sessions, "4hqb").map((session) => session.id)).toEqual(["sess-mxh8wd22-4hqb"]);
    expect(filterSessions(sessions, "SESS-MXHBUGMY").map((session) => session.id)).toEqual(["sess-mxhbugmy-8cn8"]);
  });

  it("reports no match instead of everything", () => {
    expect(filterSessions(sessions, "没有这个")).toEqual([]);
  });
});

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

  it("does not count a readable session with foreign records as unreadable", () => {
    // A known format whose log holds a type it does not allow is still shown in
    // the list and can be opened read-only; it is not one of the files this
    // build cannot open.
    expect(
      unreadableNotice([
        ...sessions,
        { id: "sess-mixed", state: "invalid-records", format: "01M9G0FKZQBHMSQ8QB0W9TFJ1C", unknownTypes: ["x/y"], createdAt: 5 }
      ])
    ).toBeUndefined();
  });
});
