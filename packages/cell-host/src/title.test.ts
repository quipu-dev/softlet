import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession } from "@softlet/session";
import { describe, expect, it } from "vitest";
import { ensureSessionTitle, sessionTitle } from "./title.js";

const instance = () => mkdtempSync(join(tmpdir(), "softlet-title-"));

describe("sessionTitle", () => {
  it("uses the first user message and collapses its whitespace", () => {
    expect(sessionTitle("  给我做一个\n俯卧撑  打卡  ")).toBe("给我做一个 俯卧撑 打卡");
  });

  it("cuts at the limit and marks the cut", () => {
    const text = "一二三四五六七八九十一二三四五六七八九十多出来的";
    expect(sessionTitle(text)).toBe("一二三四五六七八九十一二三四五六七八九十…");
  });

  it("counts code points, not UTF-16 units", () => {
    expect(sessionTitle("😀".repeat(20))).toBe("😀".repeat(20));
    expect(sessionTitle("😀".repeat(21))).toBe(`${"😀".repeat(20)}…`);
  });

  it("returns an empty string for whitespace, so the caller can skip it", () => {
    expect(sessionTitle(" \n\t ")).toBe("");
  });
});

describe("ensureSessionTitle", () => {
  it("names a session once and leaves later turns alone", () => {
    const session = createSession(instance(), "demo");

    expect(ensureSessionTitle(session, "给我做一个俯卧撑打卡应用")).toBe("给我做一个俯卧撑打卡应用");
    expect(ensureSessionTitle(session, "再加一个统计")).toBeUndefined();
    expect(session.title()).toBe("给我做一个俯卧撑打卡应用");
  });

  it("does not write a title for a whitespace-only message", () => {
    const session = createSession(instance(), "demo");
    expect(ensureSessionTitle(session, "  \n ")).toBeUndefined();
    expect(session.title()).toBeUndefined();
  });

  it("keeps a title the session was created with", () => {
    const session = createSession(instance(), "demo");
    session.append("session/title", { title: "显式标题" });
    expect(ensureSessionTitle(session, "别的内容")).toBeUndefined();
    expect(session.title()).toBe("显式标题");
  });
});
