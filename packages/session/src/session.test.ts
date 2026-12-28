import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SESSION_FORMAT,
  SESSION_FORMATS,
  SessionFormatMismatch,
  SessionVocabularyError,
  appendCurrentRecord,
  appendRecord,
  createSession,
  currentSession,
  deleteSession,
  inspectSession,
  isValidSessionId,
  listSessions,
  mintSessionFormat,
  openSession,
  selectSession,
  type LiveSession,
  type SessionFile,
  type SessionFormats
} from "./index.js";

const instance = () => mkdtempSync(join(tmpdir(), "softlet-session-"));

/**
 * Fixture formats a test can hold side by side; none is a real one. They model
 * the shape of the real rule: each format declares its own vocabulary, a newer
 * one may add a type, and an older format never inherits it.
 */
const FIXTURE_OLD = "01AAAAAAAAAAAAAAAAAAAAAAAA";
const FIXTURE_NEW = "01BBBBBBBBBBBBBBBBBBBBBBBB";
const FIXTURE_F2 = "01CCCCCCCCCCCCCCCCCCCCCCCC";
const FIXTURE_ONLY = "fixture/new-type";
const FIXTURE_F2_ONLY = "fixture/f2-only";
const fixtureFormats: SessionFormats = {
  [FIXTURE_OLD]: ["turn/user", "session/title"],
  [FIXTURE_NEW]: ["turn/user", "session/title", FIXTURE_ONLY],
  [FIXTURE_F2]: ["turn/user", "session/title", FIXTURE_ONLY, FIXTURE_F2_ONLY]
};

/**
 * A session in a fixture format, written as a header line the way an older
 * build left it. `createSession` only writes the current format, so a fixture
 * format exists on disk only by writing the file.
 */
function fixtureSession(
  dir: string,
  id: string,
  format: string,
  records: Array<{ type: string; data: Record<string, unknown> }> = []
): SessionFile {
  const path = join(dir, "sessions", id, "session.jsonl");
  mkdirSync(join(dir, "sessions", id), { recursive: true });
  const lines = [JSON.stringify({ type: "session", format, id, instanceId: "demo", createdAt: 1000 })];
  records.forEach((record, index) => {
    lines.push(JSON.stringify({ type: record.type, seq: index + 1, time: 1001 + index, data: record.data }));
  });
  writeFileSync(path, `${lines.join("\n")}\n`);
  return openSession(dir, id, fixtureFormats);
}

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


describe("format vocabularies", () => {
  it("accepts a record type the format allows and refuses one it does not, writing nothing", () => {
    const dir = instance();
    const session = createSession(dir, "demo", { now: 1000 });
    session.append("turn/user", { text: "hi" }, { time: 1001 });
    const before = readFileSync(session.path, "utf8");

    expect(() => session.append(FIXTURE_ONLY, { x: 1 })).toThrow(SessionVocabularyError);
    // Not one byte of the log moved, and the refused record left no trace.
    expect(readFileSync(session.path, "utf8")).toBe(before);
    expect(session.records().map((record) => record.seq)).toEqual([1]);

    // The header keeps the format it was created in and seq stays continuous.
    const header = JSON.parse(readFileSync(session.path, "utf8").split("\n")[0] ?? "") as { format: string };
    expect(header.format).toBe(SESSION_FORMAT);
    session.append("session/title", { title: "ok" });
    expect(openSession(dir, session.id).records().map((record) => record.seq)).toEqual([1, 2]);
  });

  it("keeps each known format's vocabulary its own, in the same build", () => {
    const dir = instance();
    const older = fixtureSession(dir, "sess-older", FIXTURE_OLD);
    const newer = fixtureSession(dir, "sess-newer", FIXTURE_NEW);

    older.append("turn/user", { text: "old" });
    newer.append(FIXTURE_ONLY, { x: 1 });
    // A type only the newer format allows is refused by the older one.
    expect(() => older.append(FIXTURE_ONLY, {})).toThrow(SessionVocabularyError);
    expect(readFileSync(older.path, "utf8")).not.toContain(FIXTURE_ONLY);

    const reopenedOld = openSession(dir, "sess-older", fixtureFormats);
    const reopenedNew = openSession(dir, "sess-newer", fixtureFormats);
    expect(reopenedOld.header.format).toBe(FIXTURE_OLD);
    expect(reopenedOld.records().map((record) => record.type)).toEqual(["turn/user"]);
    expect(reopenedNew.header.format).toBe(FIXTURE_NEW);
    expect(reopenedNew.records().map((record) => record.type)).toEqual([FIXTURE_ONLY]);
    // The production build knows neither fixture format.
    expect(() => openSession(dir, "sess-newer")).toThrow(SessionFormatMismatch);
  });

  it("refuses a newer format's type in an older session while that session's own types keep working", () => {
    // The shape of the next real change: a format F2 adds `fixture/f2-only`.
    // A session in the format before it (F1-shaped fixture) rejects that type
    // and keeps reading and writing everything its own vocabulary allows; the
    // production current format rejects the fixture type as well.
    const dir = instance();
    const f1 = fixtureSession(dir, "sess-f1", FIXTURE_NEW, [{ type: "turn/user", data: { text: "old" } }]);
    const f2 = fixtureSession(dir, "sess-f2", FIXTURE_F2);
    const before = readFileSync(f1.path, "utf8");

    expect(() => f1.append(FIXTURE_F2_ONLY, { x: 1 })).toThrow(SessionVocabularyError);
    expect(readFileSync(f1.path, "utf8")).toBe(before);

    // Its own vocabulary is untouched: old and new-to-it types both still work.
    f1.append(FIXTURE_ONLY, { x: 2 });
    f1.append("session/title", { title: "still writable" });
    const reopenedF1 = openSession(dir, "sess-f1", fixtureFormats);
    expect(reopenedF1.header.format).toBe(FIXTURE_NEW);
    expect(reopenedF1.records().map((record) => record.type)).toEqual(["turn/user", FIXTURE_ONLY, "session/title"]);
    expect(reopenedF1.violations()).toEqual([]);

    // Only the newer format accepts the new type.
    f2.append(FIXTURE_F2_ONLY, { x: 3 });
    expect(openSession(dir, "sess-f2", fixtureFormats).records().map((record) => record.type)).toEqual([
      FIXTURE_F2_ONLY
    ]);

    // A production current-format session does not know the fixture type.
    const current = createSession(dir, "demo", { now: 1000 });
    expect(() => current.append(FIXTURE_F2_ONLY, {})).toThrow(SessionVocabularyError);
  });

  it("reports a record type outside the format's vocabulary in a log, and refuses to append to it", () => {
    const dir = instance();
    const path = join(dir, "sessions", "sess-mixed", "session.jsonl");
    mkdirSync(join(dir, "sessions", "sess-mixed"), { recursive: true });
    writeFileSync(
      path,
      `${JSON.stringify({ type: "session", format: FIXTURE_OLD, id: "sess-mixed", instanceId: "demo", createdAt: 1000 })}\n` +
        `${JSON.stringify({ type: "turn/user", seq: 1, time: 1001, data: { text: "a" } })}\n` +
        `${JSON.stringify({ type: FIXTURE_ONLY, seq: 2, time: 1002, data: {} })}\n`
    );

    expect(inspectSession(dir, "sess-mixed", fixtureFormats)).toMatchObject({
      id: "sess-mixed",
      state: "invalid-records",
      format: FIXTURE_OLD,
      unknownTypes: [FIXTURE_ONLY]
    });
    expect(listSessions(dir, fixtureFormats).map((summary) => [summary.id, summary.state, summary.unknownTypes])).toEqual([
      ["sess-mixed", "invalid-records", [FIXTURE_ONLY]]
    ]);

    // Readable and exportable: the records still load and the header is untouched.
    const file = openSession(dir, "sess-mixed", fixtureFormats);
    expect(file.records().map((record) => record.type)).toEqual(["turn/user", FIXTURE_ONLY]);
    expect(file.violations()).toEqual([{ seq: 2, type: FIXTURE_ONLY }]);

    // Writable no more: even a type the format allows is refused while the log is mixed.
    const before = readFileSync(path, "utf8");
    expect(() => file.append("turn/user", { text: "b" })).toThrow(SessionVocabularyError);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("gates writes through a session object from an older generation", () => {
    // A live SessionFile created by a predecessor generation keeps that
    // generation's class: only header, records, refresh and append exist. The
    // gate is the caller's code, so it still holds for that object.
    const dir = instance();
    const real = createSession(dir, "demo", { id: "sess-shared" });
    const log: Array<{ type: string; seq: number; time: number; data: Record<string, unknown> }> = [];
    const appended: string[] = [];
    const older = {
      id: real.id,
      header: real.header,
      records: () => [...log],
      refresh: () => {},
      append: (type: string, data: Record<string, unknown>) => {
        appended.push(type);
        const record = { type, seq: log.length + 1, time: 1, data };
        log.push(record);
        return record;
      },
      title: () => undefined
    } as unknown as LiveSession;

    expect(() => appendRecord(older, FIXTURE_ONLY, {})).toThrow(SessionVocabularyError);
    expect(appended).toEqual([]);
    appendRecord(older, "turn/user", { text: "ok" });
    expect(appended).toEqual(["turn/user"]);

    // A foreign record already in that log stops the next write before the
    // instance's own append runs.
    log.push({ type: FIXTURE_ONLY, seq: 2, time: 1, data: {} });
    expect(() => appendRecord(older, "turn/user", { text: "no" })).toThrow(SessionVocabularyError);
    expect(appended).toEqual(["turn/user"]);
  });

  it("keeps the cross-generation contract narrower than the class", () => {
    // `LiveSession` is what a predecessor generation's object is guaranteed to
    // have. A method added to `SessionFile` is not part of it, so calling one
    // on an inherited object fails `pnpm typecheck` instead of crashing in the
    // middle of a handed-off turn.
    const live: LiveSession = createSession(instance(), "demo");
    const callGenerationMethod = (session: LiveSession): void => {
      // @ts-expect-error `violations` is this generation's class method, not the live contract
      session.violations();
    };
    expect(typeof callGenerationMethod).toBe("function");
    expect(live.header.format).toBe(SESSION_FORMAT);
  });

  it("creates sessions only in the current format", () => {
    const dir = instance();
    const session = createSession(dir, "demo", { now: 1000 });
    const header = JSON.parse(readFileSync(session.path, "utf8").split("\n")[0] ?? "") as { format: string };
    expect(header.format).toBe(SESSION_FORMAT);
    expect(Object.hasOwn(SESSION_FORMATS, SESSION_FORMAT)).toBe(true);
    // An older known format is never minted by createSession: an old session
    // keeps its header by being opened, not by being created.
    expect(createSession(dir, "demo", { id: "sess-again" }).header.format).toBe(SESSION_FORMAT);
  });

  it("writes a current-format-only record only into the current format", () => {
    const dir = instance();
    const current = createSession(dir, "demo", { now: 1000 });
    appendCurrentRecord(current, "turn/user", { text: "current" });
    expect(current.records().map((record) => record.type)).toEqual(["turn/user"]);

    // An older known format refuses even a type it would allow: the record
    // belongs to the current format, and the session is not in it.
    const older = fixtureSession(dir, "sess-older", FIXTURE_OLD);
    const before = readFileSync(older.path, "utf8");
    try {
      appendCurrentRecord(older, "turn/user", { text: "no" });
      throw new Error("expected appendCurrentRecord to refuse an older format");
    } catch (error) {
      expect(error).toBeInstanceOf(SessionVocabularyError);
      expect(error).toMatchObject({ reason: "format", format: FIXTURE_OLD });
    }
    expect(readFileSync(older.path, "utf8")).toBe(before);

    // A fixture format is not the current write format either.
    const fixture = fixtureSession(dir, "sess-f1", FIXTURE_NEW);
    expect(() => appendCurrentRecord(fixture, "turn/user", { text: "no" })).toThrow(SessionVocabularyError);
  });

  it("refuses an unknown format without touching the file, and accepts known ones", () => {
    const dir = instance();
    const known = fixtureSession(dir, "sess-known", FIXTURE_OLD);
    const unknownPath = join(dir, "sessions", "sess-unknown", "session.jsonl");
    mkdirSync(join(dir, "sessions", "sess-unknown"), { recursive: true });
    const unknownHeader = `${JSON.stringify({ type: "session", format: "2099-01-01.1", id: "sess-unknown", instanceId: "demo", createdAt: 1000 })}\n`;
    writeFileSync(unknownPath, unknownHeader);

    expect(openSession(dir, "sess-known", fixtureFormats).header.format).toBe(FIXTURE_OLD);
    expect(() => openSession(dir, "sess-unknown", fixtureFormats)).toThrow(SessionFormatMismatch);
    expect(readFileSync(unknownPath, "utf8")).toBe(unknownHeader);
    expect(readFileSync(known.path, "utf8")).toContain(FIXTURE_OLD);
  });
});

describe("known format set", () => {
  it("keeps only the current format until a new one is minted", () => {
    expect(SESSION_FORMAT).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(Object.keys(SESSION_FORMATS)).toEqual([SESSION_FORMAT]);
  });

  it("writes new sessions in the current format only", () => {
    const dir = instance();
    const session = createSession(dir, "demo", { now: 1000 });
    expect(session.header.format).toBe(SESSION_FORMAT);
    expect(JSON.parse(readFileSync(session.path, "utf8").split("\n")[0] ?? "")).toMatchObject({
      format: SESSION_FORMAT
    });
    expect(inspectSession(dir, session.id)).toMatchObject({ state: "ok", format: SESSION_FORMAT });
  });

  it("opens a known fixture-format session in place, without rewriting its header", () => {
    const dir = instance();
    const older = fixtureSession(dir, "sess-older", FIXTURE_NEW, [
      { type: "turn/user", data: { text: "old" } }
    ]);
    const path = older.path;
    const before = readFileSync(path, "utf8");

    const opened = openSession(dir, "sess-older", fixtureFormats);
    expect(opened.header.format).toBe(FIXTURE_NEW);
    expect(opened.records().map((record) => record.type)).toEqual(["turn/user"]);
    expect(opened.violations()).toEqual([]);
    // Reading is not rewriting: the header line is byte-identical.
    expect(readFileSync(path, "utf8")).toBe(before);

    // It keeps taking its own vocabulary, in its own header, with the next seq.
    opened.append(FIXTURE_ONLY, { x: 1 }, { time: 1002 });
    const lines = readFileSync(path, "utf8").split("\n").filter((line) => line !== "");
    expect(JSON.parse(lines[2] ?? "")).toMatchObject({ type: FIXTURE_ONLY, seq: 2 });
    expect(inspectSession(dir, "sess-older", fixtureFormats)).toMatchObject({ state: "ok", format: FIXTURE_NEW });
  });

  it("keeps a known older-format current session current instead of starting a new one", () => {
    const dir = instance();
    fixtureSession(dir, "sess-older", FIXTURE_NEW);
    writeFileSync(join(dir, "sessions", "current"), "sess-older\n");

    const opened = currentSession(dir, "demo", fixtureFormats);
    expect(opened.id).toBe("sess-older");
    expect(opened.header.format).toBe(FIXTURE_NEW);
    expect(listSessions(dir, fixtureFormats).map((summary) => summary.id)).toEqual(["sess-older"]);
  });

  it("refuses a newer fixture-format session to a reader that only knows an older fixture format", () => {
    const dir = instance();
    const session = fixtureSession(dir, "sess-newer", FIXTURE_F2, [{ type: FIXTURE_ONLY, data: {} }]);
    // An older build's table: only the older fixture format, with its vocabulary.
    const oldReader: SessionFormats = {
      [FIXTURE_NEW]: fixtureFormats[FIXTURE_NEW] ?? []
    };
    const before = readFileSync(session.path, "utf8");

    expect(() => openSession(dir, session.id, oldReader)).toThrow(SessionFormatMismatch);
    try {
      openSession(dir, session.id, oldReader);
    } catch (error) {
      expect(error).toMatchObject({ found: FIXTURE_F2, known: [FIXTURE_NEW] });
    }
    expect(inspectSession(dir, session.id, oldReader)).toMatchObject({
      state: "unreadable-format",
      format: FIXTURE_F2
    });
    // Refused, not converted: the file is untouched.
    expect(readFileSync(session.path, "utf8")).toBe(before);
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
