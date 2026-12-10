import { describe, expect, it } from "vitest";
import type { SessionSummary } from "./api.js";
import { filterSessions } from "./sessions.js";

const sessions: SessionSummary[] = [
  { id: "sess-mxhbzn7u-ca8e", title: "加一个仓库面板", createdAt: 1, records: 12 },
  { id: "sess-mxhbugmy-8cn8", title: "Search the vault", createdAt: 2, records: 3 },
  { id: "sess-mxh8wd22-4hqb", createdAt: 3, records: 0 }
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
