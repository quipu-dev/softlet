import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createSession, currentSession, listSessions, openSession, selectSession } from "../src/index.js";

const instance = () => mkdtempSync(join(tmpdir(), "softlet-session-"));

describe("session records", () => {
  it("writes a header and append-only records with monotonic seq", () => {
    const dir = instance();
    const session = createSession(dir, "demo", { now: 1000 });
    session.append("turn/user", { text: "hi" }, { time: 1001 });
    session.append("tool/call", { toolName: "read_page" }, { time: 1002 });

    const reopened = openSession(dir, session.id);
    expect(reopened.header).toMatchObject({ type: "session", version: 1, instanceId: "demo" });
    expect(reopened.records().map((record) => record.seq)).toEqual([1, 2]);
    expect(reopened.records()[0]).toMatchObject({ type: "turn/user", data: { text: "hi" } });
  });

  it("never appends the same kernel event twice", () => {
    const dir = instance();
    const session = createSession(dir, "demo");
    session.append("tool/call", { toolName: "read_page" }, { eventId: "evt-1" });
    session.append("tool/call", { toolName: "read_page" }, { eventId: "evt-1" });

    // A resumed run re-reads the same log; dedupe has to survive a reopen.
    const reopened = openSession(dir, session.id);
    expect(reopened.records()).toHaveLength(1);
    expect(reopened.append("tool/call", {}, { eventId: "evt-1" })).toBeUndefined();
  });

  it("switches the current pointer to an existing session", () => {
    const dir = instance();
    const first = currentSession(dir, "demo");
    const second = createSession(dir, "demo", { now: 2000 });
    expect(currentSession(dir, "demo").id).toBe(second.id);

    const selected = selectSession(dir, first.id);
    expect(selected.id).toBe(first.id);
    expect(currentSession(dir, "demo").id).toBe(first.id);
    expect(() => selectSession(dir, "missing")).toThrow("session not found");
  });

  it("keeps one current session per instance and lists them", () => {
    const dir = instance();
    const first = currentSession(dir, "demo");
    const second = currentSession(dir, "demo");
    expect(second.id).toBe(first.id);

    first.append("session/title", { title: "俯卧撑打卡" });
    const listed = listSessions(dir);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: first.id, title: "俯卧撑打卡", records: 1 });
  });
});
