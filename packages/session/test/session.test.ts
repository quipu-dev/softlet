import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SESSION_FORMAT,
  SessionFormatMismatch,
  createSession,
  currentSession,
  deleteSession,
  inspectSession,
  isValidSessionId,
  listSessions,
  mintSessionFormat,
  openSession,
  selectSession
} from "../src/index.js";

const instance = () => mkdtempSync(join(tmpdir(), "softlet-session-"));

describe("session records", () => {
  it("writes a header and append-only records with monotonic seq", () => {
    const dir = instance();
    const session = createSession(dir, "demo", { now: 1000 });
    session.append("turn/user", { text: "hi" }, { time: 1001 });
    session.append("tool/call", { toolName: "read" }, { time: 1002 });

    expect(session.path.endsWith("session.jsonl")).toBe(true);
    const reopened = openSession(dir, session.id);
    expect(reopened.header).toMatchObject({ type: "session", format: SESSION_FORMAT, instanceId: "demo" });
    expect(reopened.records().map((record) => record.seq)).toEqual([1, 2]);
    expect(reopened.records()[0]).toMatchObject({ type: "turn/user", data: { text: "hi" } });
  });

  it("never appends the same kernel event twice", () => {
    const dir = instance();
    const session = createSession(dir, "demo");
    session.append("tool/call", { toolName: "read" }, { eventId: "evt-1" });
    session.append("tool/call", { toolName: "read" }, { eventId: "evt-1" });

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

  it("lists the session touched most recently first, not the newest file", () => {
    const dir = instance();
    const older = createSession(dir, "demo", { now: 1000 });
    const newer = createSession(dir, "demo", { now: 2000 });
    older.append("turn/user", { text: "later" }, { time: 3000 });

    const listed = listSessions(dir);
    expect(listed.map((summary) => summary.id)).toEqual([older.id, newer.id]);
    expect(listed[0]?.updatedAt).toBe(3000);
    // An empty session still reports when it was created, so it has an age.
    expect(listed[1]?.updatedAt).toBe(2000);
  });
});

describe("torn session files", () => {
  it("keeps the readable records and skips a line a crash cut in half", () => {
    const dir = instance();
    const session = createSession(dir, "demo", { now: 1000 });
    session.append("turn/user", { text: "hi" }, { time: 1001 });
    session.append("turn/assistant", { text: "hello" }, { time: 1002 });

    const path = join(dir, "sessions", session.id, "session.jsonl");
    appendFileSync(path, '{"type":"turn/user","seq":3,"time":1003,"data":{"text":"half');

    const reopened = openSession(dir, session.id);
    expect(reopened.records().map((record) => record.type)).toEqual(["turn/user", "turn/assistant"]);
    expect(reopened.torn).toBe(1);
  });

  it("skips a line that is not a record at all", () => {
    const dir = instance();
    const session = createSession(dir, "demo");
    session.append("turn/user", { text: "hi" });
    appendFileSync(join(dir, "sessions", session.id, "session.jsonl"), "null\n42\n");

    const reopened = openSession(dir, session.id);
    expect(reopened.records()).toHaveLength(1);
    expect(reopened.torn).toBe(2);
  });

  it("skips syntactically valid lines that lack the record shape", () => {
    const dir = instance();
    const session = createSession(dir, "demo");
    session.append("session/title", { title: "ok" });
    const path = join(dir, "sessions", session.id, "session.jsonl");
    appendFileSync(path, '{"type":"session/title"}\n{"type":"turn/start","seq":2,"time":1,"data":null}\n');
    const reopened = openSession(dir, session.id);
    expect(reopened.records()).toHaveLength(1);
    expect(reopened.torn).toBe(2);
    expect(reopened.title()).toBe("ok");
  });

  it("starts a fresh line after a torn tail so the next record survives", () => {
    const dir = instance();
    const session = createSession(dir, "demo");
    const path = join(dir, "sessions", session.id, "session.jsonl");
    appendFileSync(path, '{"type":"turn/user","seq":1,"time":1,"data":{"text":"hol');

    const reopened = openSession(dir, session.id);
    reopened.append("turn/user", { text: "next" }, { time: 2 });
    const again = openSession(dir, session.id);
    expect(again.records().map((record) => record.data.text)).toEqual(["next"]);
    expect(again.records()[0]?.seq).toBe(1);
  });

  it("starts a new session when the current header is unreadable", () => {
    const dir = instance();
    const session = createSession(dir, "demo", { now: 1000 });
    writeFileSync(join(dir, "sessions", session.id, "session.jsonl"), '{"type":"sess');

    const fresh = currentSession(dir, "demo");
    expect(fresh.id).not.toBe(session.id);
    expect(fresh.records()).toEqual([]);
  });
});

describe("format boundary", () => {
  const raw = (dir: string, id: string, header: Record<string, unknown>): string => {
    const path = join(dir, "sessions", id, "session.jsonl");
    mkdirSync(join(dir, "sessions", id), { recursive: true });
    writeFileSync(path, `${JSON.stringify(header)}\n`);
    return path;
  };
  const pointer = (dir: string, id: string): void => {
    mkdirSync(join(dir, "sessions"), { recursive: true });
    writeFileSync(join(dir, "sessions", "current"), `${id}\n`);
  };

  it("writes the format id instead of a version number", () => {
    const dir = instance();
    const session = createSession(dir, "demo", { now: 1000 });
    expect(session.header.format).toBe(SESSION_FORMAT);
    expect("version" in session.header).toBe(false);
  });

  it("mints a ULID: sortable by mint time, unique without a shared counter", () => {
    const zeros = new Uint8Array(10);
    const first = mintSessionFormat(1000, zeros);
    const later = mintSessionFormat(1001, zeros);
    expect(first).toHaveLength(26);
    expect(first).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    // Two cells minting on the same day differ in the random tail, not in a
    // sequence number they would have to agree on.
    expect(mintSessionFormat(1000, Uint8Array.from([1, ...zeros.subarray(1)]))).not.toBe(first);
    expect(first < later).toBe(true);
    expect(mintSessionFormat()).not.toBe(mintSessionFormat());
  });

  it("ships a format id that is a minted ULID, not a date and a sequence", () => {
    expect(SESSION_FORMAT).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(SESSION_FORMAT).not.toContain(".");
  });

  it("reads a pre-name session in place and keeps its file name", () => {
    const dir = instance();
    mkdirSync(join(dir, "sessions", "sess-legacy"), { recursive: true });
    writeFileSync(
      join(dir, "sessions", "sess-legacy", "session.v1.jsonl"),
      `${JSON.stringify({ type: "session", version: 1, id: "sess-legacy", instanceId: "demo", createdAt: 1000 })}\n`
    );
    writeFileSync(join(dir, "sessions", "current"), "sess-legacy\n");

    const opened = currentSession(dir, "demo");
    expect(opened.id).toBe("sess-legacy");
    expect(opened.path.endsWith("session.v1.jsonl")).toBe(true);
    // History is not renamed: the migration would be a script this project
    // does not ship.
    expect(existsSync(join(dir, "sessions", "sess-legacy", "session.jsonl"))).toBe(false);

    opened.append("turn/user", { text: "still here" });
    expect(readFileSync(opened.path, "utf8")).toContain("still here");
  });

  it("adopts a pre-id header (`version: 1`) as the first format", () => {
    const dir = instance();
    raw(dir, "sess-old", { type: "session", version: 1, id: "sess-old", instanceId: "demo", createdAt: 1000 });
    pointer(dir, "sess-old");

    const opened = currentSession(dir, "demo");
    expect(opened.id).toBe("sess-old");
    expect(opened.header.format).toBe(SESSION_FORMAT);
  });

  it("refuses a format this build does not read, and says which", () => {
    const dir = instance();
    raw(dir, "sess-future", { type: "session", format: "2099-01-01.1", id: "sess-future", instanceId: "demo", createdAt: 1000 });

    expect(() => openSession(dir, "sess-future")).toThrow(SessionFormatMismatch);
    try {
      openSession(dir, "sess-future");
    } catch (error) {
      expect(error).toMatchObject({ found: "2099-01-01.1", expected: SESSION_FORMAT });
    }
  });

  it("reports an unreadable format in the list instead of hiding the session", () => {
    const dir = instance();
    raw(dir, "sess-future", { type: "session", format: "2099-01-01.1", id: "sess-future", instanceId: "demo", createdAt: 1000 });

    expect(inspectSession(dir, "sess-future")).toMatchObject({
      id: "sess-future",
      state: "unreadable-format",
      format: "2099-01-01.1",
      createdAt: 1000
    });
    expect(listSessions(dir).map((summary) => [summary.id, summary.state])).toEqual([
      ["sess-future", "unreadable-format"]
    ]);
  });

  it("adopts records another writer appended after it cached the file", () => {
    // Two generations can share one log while a turn is finishing; the
    // survivor must not serve a transcript without the other's records.
    const dir = instance();
    const first = createSession(dir, "demo", { id: "sess-shared" });
    first.append("turn/start", { turnId: "t1", text: "开始" });
    expect(first.records()).toHaveLength(1);

    const second = openSession(dir, "sess-shared");
    second.append("turn/assistant", { text: "上一个进程写的答案" });
    expect(first.records().some((record) => record.type === "turn/assistant")).toBe(false);

    first.refresh();
    expect(first.records().at(-1)).toMatchObject({ type: "turn/assistant" });
    // Its own appends keep landing after the adopted ones.
    first.append("turn/end", { turnId: "t1", status: "completed" });
    expect(first.records().map((record) => record.type)).toEqual(["turn/start", "turn/assistant", "turn/end"]);
  });

  it("starts a new session past an unreadable current one, and keeps the old file listed", () => {
    const dir = instance();
    const path = raw(dir, "sess-future", {
      type: "session",
      format: "2099-01-01.1",
      id: "sess-future",
      instanceId: "demo",
      createdAt: 1000
    });
    pointer(dir, "sess-future");

    const fresh = currentSession(dir, "demo");
    expect(fresh.id).not.toBe("sess-future");
    expect(listSessions(dir).map((summary) => summary.state).sort()).toEqual(["ok", "unreadable-format"]);
    // The old file is not rewritten or removed to make the new session work.
    expect(readFileSync(path, "utf8")).toContain('"2099-01-01.1"');
  });
});


describe("session id boundary", () => {
  it("rejects path-shaped session ids everywhere", () => {
    const dir = instance();
    const session = createSession(dir, "demo");
    expect(isValidSessionId(session.id)).toBe(true);
    expect(isValidSessionId("../outside")).toBe(false);
    expect(isValidSessionId("./" + session.id)).toBe(false);
    expect(isValidSessionId("a/b")).toBe(false);
    expect(isValidSessionId("a\\b")).toBe(false);
    expect(isValidSessionId("")).toBe(false);
    expect(() => openSession(dir, "../outside")).toThrow("invalid session id");
    expect(() => selectSession(dir, "../outside")).toThrow("invalid session id");
    expect(() => inspectSession(dir, "../outside")).toThrow("invalid session id");
    expect(() => deleteSession(dir, "../outside")).toThrow("invalid session id");
    expect(() => createSession(dir, "demo", { id: "../outside" })).toThrow("invalid session id");
  });

  it("cannot delete the current session through an alias", () => {
    const dir = instance();
    const session = createSession(dir, "demo");
    expect(() => deleteSession(dir, session.id)).toThrow("cannot delete the current session");
    expect(() => deleteSession(dir, "./" + session.id)).toThrow("invalid session id");
    expect(() => deleteSession(dir, "../../victim")).toThrow("invalid session id");
    expect(existsSync(join(dir, "sessions", session.id, "session.jsonl"))).toBe(true);
  });

  it("refuses a session directory whose header names another session", () => {
    const dir = instance();
    const path = join(dir, "sessions", "sess-alpha", "session.jsonl");
    mkdirSync(join(dir, "sessions", "sess-alpha"), { recursive: true });
    writeFileSync(
      path,
      `${JSON.stringify({ type: "session", format: SESSION_FORMAT, id: "sess-beta", instanceId: "demo", createdAt: 1 })}\n`
    );
    expect(() => openSession(dir, "sess-alpha")).toThrow("header id does not match");
    expect(inspectSession(dir, "sess-alpha").state).toBe("unreadable-header");
  });

  it("adopts another writer's records before computing the next seq", () => {
    const dir = instance();
    const first = createSession(dir, "demo", { id: "sess-shared" });
    first.append("turn/start", { turnId: "t1", text: "a" });
    const second = openSession(dir, "sess-shared");
    second.append("turn/user", { text: "b" });
    first.append("turn/end", { turnId: "t1", status: "done" });
    expect(first.records().map((record) => record.seq)).toEqual([1, 2, 3]);
  });
});
