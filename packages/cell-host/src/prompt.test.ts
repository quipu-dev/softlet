import { describe, expect, it } from "vitest";
import { buildSystemPrompt } from "./prompt.js";

/** The core tool names; the prompt itself must not list any of them. */
const CORE_TOOLS = ["read", "write", "edit", "shell", "job", "apply"];

describe("system prompt", () => {
  it("carries the reading rule for named blocks", () => {
    const text = buildSystemPrompt();
    expect(text).toContain("<context_blocks>");
    for (const name of ["cell_identity", "project_instructions", "tool_catalog", "update", "event", "interjection"]) {
      expect(text).toContain(name);
    }
    expect(text).toContain("同名块出现多次时只有最后一份有效");
  });

  it("keeps the universal rules", () => {
    const text = buildSystemPrompt();
    expect(text).toContain("<rules>");
    expect(text).toContain("只改用户要求的东西");
    expect(text).toContain("源码是当前状态");
    expect(text).toContain("热替换");
    expect(text).not.toContain("写进去就是当前状态");
    expect(text).toContain("失败是反馈");
    expect(text).toContain("credentials.env");
  });

  it("no longer describes the cell or its tool catalog", () => {
    const text = buildSystemPrompt();
    for (const name of CORE_TOOLS) expect(text).not.toContain(`- ${name}：`);
    expect(text).not.toContain("dist/cell-host/main.js");
    expect(text).not.toContain("AGENTS.md");
    expect(text).not.toContain("/home/");
  });

  it("has no input: every cell of this build freezes the same text", () => {
    expect(buildSystemPrompt()).toBe(buildSystemPrompt());
  });
});
