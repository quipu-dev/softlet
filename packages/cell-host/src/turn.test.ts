import { describe, expect, it } from "vitest";
import type { SessionRecord } from "@softlet/session";
import { danglingCalls, isOpen, isResumable, lastTurn } from "./turn.js";

let seq = 0;
function record(type: string, data: Record<string, unknown>): SessionRecord {
  seq += 1;
  return { type, seq, time: seq, data };
}

describe("turn state", () => {
  it("reads an open turn", () => {
    const turn = lastTurn([
      record("turn/start", { turnId: "t1", text: "加个按钮" }),
      record("message/user", { text: "加个按钮" })
    ]);
    expect(turn).toMatchObject({ turnId: "t1", text: "加个按钮", attempts: 0 });
    expect(isOpen(turn)).toBe(true);
    expect(isResumable(turn)).toBe(true);
  });

  it("closes the turn it names and ignores another turn's end", () => {
    const closed = lastTurn([
      record("turn/start", { turnId: "t1", text: "一" }),
      record("turn/end", { turnId: "other", status: "done" }),
      record("turn/end", { turnId: "t1", status: "done" })
    ]);
    expect(closed?.end).toEqual({ status: "done" });
    expect(isOpen(closed)).toBe(false);
    expect(isResumable(closed)).toBe(false);
  });

  it("counts resumes and keeps the interrupt reason", () => {
    const turn = lastTurn([
      record("turn/start", { turnId: "t1", text: "一" }),
      record("turn/interrupt", { turnId: "t1", reason: "crash" }),
      record("turn/resume", { turnId: "t1", attempt: 1 }),
      record("turn/resume", { turnId: "t1", attempt: 2 })
    ]);
    expect(turn?.attempts).toBe(2);
    expect(turn?.interrupted).toBe("crash");
  });

  it("keeps a stopped turn resumable until it is closed as done", () => {
    const stopped = lastTurn([
      record("turn/start", { turnId: "t1", text: "一" }),
      record("turn/end", { turnId: "t1", status: "interrupted", reason: "user" })
    ]);
    expect(isOpen(stopped)).toBe(false);
    expect(isResumable(stopped)).toBe(true);
  });

  it("reports nothing for a log without turns", () => {
    expect(lastTurn([record("message/user", { text: "旧会话" })])).toBeUndefined();
    expect(isResumable(undefined)).toBe(false);
  });
});

describe("dangling calls", () => {
  it("names the calls whose result never landed", () => {
    const calls = danglingCalls([
      record("turn/start", { turnId: "t1", text: "重启一下" }),
      record("tool/call", { toolCallId: "a1", name: "shell", arguments: { command: "curl restart" } }),
      record("tool/call", { toolCallId: "a2", name: "read", arguments: { path: "x" } }),
      record("tool/result", { toolCallId: "a2", name: "read", ok: true, preview: "" })
    ]);
    expect(calls).toEqual([{ toolCallId: "a1", name: "shell" }]);
  });

  it("matches id-less records in order, and forgets the previous turn", () => {
    const calls = danglingCalls([
      record("tool/call", { name: "shell", arguments: { command: "旧回合" } }),
      record("turn/start", { turnId: "t2", text: "新的" }),
      record("tool/call", { name: "shell", arguments: { command: "一" } }),
      record("tool/call", { name: "shell", arguments: { command: "二" } }),
      record("tool/result", { name: "shell", ok: true, preview: "" })
    ]);
    expect(calls).toEqual([{ name: "shell" }]);
  });

  it("reports nothing once every call has a result", () => {
    expect(
      danglingCalls([
        record("turn/start", { turnId: "t1", text: "一" }),
        record("tool/call", { toolCallId: "a1", name: "shell", arguments: {} }),
        record("tool/result", { toolCallId: "a1", name: "shell", ok: true, preview: "" })
      ])
    ).toEqual([]);
  });
});
