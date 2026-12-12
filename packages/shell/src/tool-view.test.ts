import { describe, expect, it } from "vitest";
import { toolViewOf } from "./tool-view.js";

const shellPreview = JSON.stringify({
  exitCode: 2,
  stdout: "one\ntwo\n",
  stderr: "boom\n",
  truncated: false,
  foregroundSeconds: 60
});

describe("tool row body", () => {
  it("splits a shell result into exit facts, stdout and stderr", () => {
    const view = toolViewOf({ name: "shell", arguments: { command: "pnpm test" }, preview: shellPreview, ok: false });
    expect(view.input).toEqual([{ label: "命令", kind: "code", text: "pnpm test" }]);
    expect(view.output.map((section) => section.label)).toEqual(["结果", "stdout", "stderr"]);
    expect(view.output[0]).toMatchObject({ kind: "meta", text: "退出码 2" });
    expect(view.output[1]).toMatchObject({ kind: "code", text: "one\ntwo\n" });
    expect(view.output[2]).toMatchObject({ kind: "code", text: "boom\n", tone: "warn" });
    // The lossless form is still reachable, but folded away from the body.
    expect(view.raw).toContain("输出（原始）");
    expect(view.raw).toContain('"exitCode": 2');
  });

  it("keeps the output of a shell command that has none explicit", () => {
    const preview = JSON.stringify({ exitCode: 0, stdout: "", stderr: "", truncated: true });
    const view = toolViewOf({ name: "shell", arguments: { command: "true" }, preview, ok: true });
    expect(view.output.map((section) => section.label)).toEqual(["结果", "输出"]);
    expect(view.output[0]?.text).toContain("退出码 0");
    expect(view.output[0]?.text).toContain("输出已截断");
    expect(view.output[1]?.text).toBe("（没有输出）");
  });

  it("shows a promoted shell as a background receipt without repeating its JSON", () => {
    const preview = JSON.stringify({ background: true, jobId: "job-1", pid: 7, tail: "ready\n" });
    const view = toolViewOf({ name: "shell", arguments: { command: "pnpm dev" }, preview, ok: true });
    expect(view.output).toEqual([]);
    expect(view.raw).toContain('"background": true');
  });

  it("treats a read result as the file text, not as JSON", () => {
    const text = '{\n  "name": "agent.json"\n}\n';
    const view = toolViewOf({ name: "read", arguments: { path: "agent.json" }, preview: text, ok: true });
    expect(view.input).toEqual([{ label: "路径", kind: "meta", text: "agent.json" }]);
    expect(view.output).toEqual([{ label: "内容", kind: "code", text }]);
    expect(view.raw).not.toContain("输出（原始）");
  });

  it("shows a write's content as text and its result as a size", () => {
    const view = toolViewOf({
      name: "write",
      arguments: { path: "a.ts", content: "export const a = 1;\n" },
      preview: JSON.stringify({ path: "a.ts", bytes: 20 }),
      ok: true
    });
    expect(view.input).toEqual([
      { label: "路径", kind: "meta", text: "a.ts" },
      { label: "内容", kind: "code", text: "export const a = 1;\n" }
    ]);
    expect(view.output).toEqual([{ label: "写入", kind: "meta", text: "20 字节" }]);
  });

  it("shows an edit's two sides and how many replacements happened", () => {
    const view = toolViewOf({
      name: "edit",
      arguments: { path: "a.ts", oldString: "old", newString: "new" },
      preview: JSON.stringify({ path: "a.ts", replaced: 1 }),
      ok: true
    });
    expect(view.input.map((section) => section.label)).toEqual(["路径", "替换前", "替换后"]);
    expect(view.output).toEqual([{ label: "替换", kind: "meta", text: "1 处" }]);
  });

  it("marks a failed build and keeps its log", () => {
    const preview = JSON.stringify({ ok: false, revision: 4, log: "tsc: error" });
    const view = toolViewOf({ name: "apply", arguments: {}, preview, ok: true });
    expect(view.output[0]).toEqual({ label: "构建", kind: "meta", text: "失败" });
    expect(view.output[1]).toMatchObject({ label: "构建日志", tone: "warn", text: "tsc: error" });
  });

  it("keeps a plain error as text and does not invent a raw block", () => {
    const view = toolViewOf({ name: "read", arguments: { path: "missing" }, preview: "not_found: missing", ok: false });
    expect(view.output).toEqual([{ label: "错误", kind: "text", text: "not_found: missing", tone: "warn" }]);
    expect(view.raw).toBe('输入\n{\n  "path": "missing"\n}');
  });

  it("labels a job read with its tail and status", () => {
    const preview = JSON.stringify({
      id: "job-1",
      command: "pnpm dev",
      status: "running",
      pid: 9,
      tail: "ready\n",
      bytes: 6
    });
    const view = toolViewOf({ name: "job", arguments: { action: "read", id: "job-1" }, preview, ok: true });
    expect(view.input.map((section) => section.label)).toEqual(["动作", "任务"]);
    expect(view.output.map((section) => section.label)).toEqual(["任务", "状态", "pid", "日志"]);
    expect(view.output[1]?.text).toContain("运行中");
    expect(view.output.at(-1)).toMatchObject({ kind: "code", text: "ready\n" });
  });

  it("renders an unknown tool's JSON as a fallback section", () => {
    const view = toolViewOf({ name: "custom", arguments: { path: "x" }, preview: '{"a":1}', ok: true });
    expect(view.output[0]).toMatchObject({ label: "结果", kind: "code" });
    expect(view.raw).toContain('"a": 1');
  });

  it("renders a running row's body without an output section", () => {
    const view = toolViewOf({ name: "shell", arguments: { command: "sleep 1" } });
    expect(view.output).toEqual([]);
    expect(view.raw).toBe('输入\n{\n  "command": "sleep 1"\n}');
  });
});
