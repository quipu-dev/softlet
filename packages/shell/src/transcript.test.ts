import { describe, expect, it } from "vitest";
import type { Item } from "./types.js";
import {
  backgroundReceiptOf,
  formatDuration,
  formatElapsed,
  groupTurns,
  latestCompletedParagraphFirstLine,
  reasoningText,
  thinkingSummary,
  toolSummary,
  turnLabel
} from "./transcript.js";

describe("reasoning text", () => {
  it("drops the signature block the model may prefix", () => {
    expect(reasoningText("<signature>abc</signature>\n真正的思考")).toBe("真正的思考");
    expect(reasoningText("<signature>abc")).toBe("");
    expect(reasoningText("普通思考")).toBe("普通思考");
  });
});

describe("thinking summary", () => {
  it("uses the first line once the turn is done", () => {
    expect(thinkingSummary("第一行\n第二行", false)).toBe("第一行");
  });

  it("advances to the last finished paragraph while streaming", () => {
    expect(latestCompletedParagraphFirstLine("旧段落\n\n新段落首行\n新段落第二行")).toBe("新段落首行");
    expect(thinkingSummary("旧段落\n\n新段落首行\n还在写", true)).toBe("新段落首行");
  });

  it("keeps a single-line thought visible while streaming", () => {
    expect(thinkingSummary("只有一行", true)).toBe("只有一行");
    expect(thinkingSummary("**只有一行**", true)).toBe("只有一行");
    expect(thinkingSummary("\n只有一行", true)).toBe("只有一行");
  });

  it("removes emphasis markers", () => {
    expect(thinkingSummary("**重点** 在这", false)).toBe("重点 在这");
  });
});

describe("tool summary", () => {
  it("names what the call was about", () => {
    expect(toolSummary("read", { path: "packages/cell-host/src/main.ts" })).toBe("packages/cell-host/src/main.ts");
    expect(toolSummary("write", { path: "packages/index.html", content: "x" })).toBe("packages/index.html");
    expect(toolSummary("edit", { path: "AGENTS.md" })).toBe("AGENTS.md");
    expect(toolSummary("shell", { command: "ls -la\npwd" })).toBe("ls -la");
  });
});

describe("turns", () => {
  const items: Item[] = [
    { kind: "user", text: "加个 ping", time: 1000 },
    { kind: "thinking", text: "先看看结构", time: 1100 },
    { kind: "tool", phase: "call", name: "read", arguments: { path: "agent.json" }, time: 1200 },
    { kind: "tool", phase: "result", name: "read", ok: true, preview: "{}", time: 1300 },
    { kind: "assistant", text: "中间说明", time: 1400 },
    { kind: "tool", phase: "call", name: "write", arguments: { path: "tools/ping.ts" }, time: 1500 },
    { kind: "tool", phase: "result", name: "write", ok: true, preview: "ok", time: 1600 },
    { kind: "assistant", text: "做好了", time: 2000 },
    // A usage sample belongs to the footer, not to a turn: it must not leak
    // into the rows or the answer.
    { kind: "usage", input: 10, output: 20, time: 2100 }
  ];

  it("keeps the trailing answer out of the folded process", () => {
    const [turn] = groupTurns(items, false);
    expect(turn?.user).toBe("加个 ping");
    // The answer carries the moment its text stopped moving.
    expect(turn?.answer).toEqual([{ text: "做好了", time: 2000 }]);
    expect(turn?.rows.map((row) => row.kind)).toEqual(["thinking", "tool", "narration", "tool"]);
    expect(turn?.steps).toBe(2);
    expect(turn?.tools).toEqual(["read", "write"]);
    expect(turn?.status).toBe("done");
  });

  it("starts the live clock at the prompt, not the first token", () => {
    const [turn] = groupTurns([{ kind: "user", text: "想一下", time: 1000 }], true);
    expect(turn?.startedAt).toBe(1000);

    const [withToken] = groupTurns(
      [
        { kind: "user", text: "想一下", time: 1000 },
        { kind: "thinking", text: "先看看", time: 2500 }
      ],
      true
    );
    expect(withToken?.startedAt).toBe(1000);
  });

  it("keeps the draft and resume flags on each answer block", () => {
    const [turn] = groupTurns(
      [
        { kind: "user", text: "写一段", time: 1000 },
        { kind: "assistant", text: "写到一半", time: 2000, draft: true },
        { kind: "assistant", text: "，写完了。", time: 3000, draft: true, resumed: true }
      ],
      false
    );
    // Two bubbles on purpose: the interrupted half and its continuation.
    expect(turn?.answer).toEqual([
      { text: "写到一半", time: 2000, draft: true },
      { text: "，写完了。", time: 3000, draft: true, resumed: true }
    ]);
  });

  it("folds live output into the call that is still open", () => {
    const [turn] = groupTurns(
      [
        { kind: "user", text: "跑一下", time: 1000 },
        { kind: "tool", phase: "call", name: "shell", arguments: { command: "ls" }, time: 1100 },
        { kind: "tool", phase: "output", name: "shell", text: "a\n", time: 1200 },
        { kind: "tool", phase: "output", name: "shell", text: "b\n", time: 1300 },
        { kind: "tool", phase: "result", name: "shell", ok: true, preview: "a\nb", time: 1400 }
      ],
      false
    );
    const tool = turn?.rows.find((row): row is Extract<typeof row, { kind: "tool" }> => row.kind === "tool");
    expect(tool).toMatchObject({ name: "shell", output: "a\nb\n", ok: true, preview: "a\nb" });
  });

  it("pairs a call with its result", () => {
    const [turn] = groupTurns(items, false);
    const tools = (turn?.rows ?? []).filter((row) => row.kind === "tool");
    expect(tools[0]).toMatchObject({ name: "read", ok: true, preview: "{}" });
    expect(tools[1]).toMatchObject({ name: "write", ok: true, preview: "ok" });
  });

  it("pairs a parallel batch by id, one row per call", () => {
    // The shape a batch leaves in the log: every call first, then its results.
    const [turn] = groupTurns(
      [
        { kind: "user", text: "查两处", time: 1000 },
        { kind: "tool", phase: "call", toolCallId: "a1", name: "shell", arguments: { command: "grep -n class" }, time: 1100 },
        { kind: "tool", phase: "call", toolCallId: "a2", name: "shell", arguments: { command: "sed -n 500,560p" }, time: 1100 },
        { kind: "tool", phase: "result", toolCallId: "a1", name: "shell", ok: true, preview: "84:function sessionOf", time: 1200 },
        { kind: "tool", phase: "result", toolCallId: "a2", name: "shell", ok: true, preview: "const message = error", time: 1300 }
      ],
      false
    );
    const tools = (turn?.rows ?? []).filter((row) => row.kind === "tool");
    expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({ name: "shell", summary: "grep -n class", ok: true, preview: "84:function sessionOf" });
    expect(tools[1]).toMatchObject({ name: "shell", summary: "sed -n 500,560p", ok: true, preview: "const message = error" });
  });

  it("pairs an id-less batch in dispatch order instead of stacking rows", () => {
    // Older sessions wrote no ids: results still arrive in the order of calls.
    const [turn] = groupTurns(
      [
        { kind: "user", text: "查两处", time: 1000 },
        { kind: "tool", phase: "call", name: "shell", arguments: { command: "grep -n class" }, time: 1100 },
        { kind: "tool", phase: "call", name: "shell", arguments: { command: "sed -n 500,560p" }, time: 1100 },
        { kind: "tool", phase: "result", name: "shell", ok: true, preview: "84:", time: 1200 },
        { kind: "tool", phase: "result", name: "shell", ok: true, preview: "const", time: 1300 }
      ],
      false
    );
    const tools = (turn?.rows ?? []).filter((row) => row.kind === "tool");
    expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({ summary: "grep -n class", ok: true, preview: "84:" });
    expect(tools[1]).toMatchObject({ summary: "sed -n 500,560p", ok: true, preview: "const" });
  });

  it("leaves a call without a result running while the turn is live", () => {
    const [turn] = groupTurns(
      [
        { kind: "user", text: "跑一下", time: 1000 },
        { kind: "tool", phase: "call", toolCallId: "a1", name: "shell", arguments: { command: "sleep 99" }, time: 1100 }
      ],
      true
    );
    const tools = (turn?.rows ?? []).filter((row) => row.kind === "tool");
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ summary: "sleep 99" });
    expect(tools[0]?.ok).toBeUndefined();
  });

  it("closes a call the finished turn left without a result", () => {
    const [turn] = groupTurns(
      [
        { kind: "user", text: "重启一下", time: 1000 },
        { kind: "tool", phase: "call", toolCallId: "a1", name: "shell", arguments: { command: "curl /api/restart" }, time: 1100 }
      ],
      false
    );
    const [tool] = (turn?.rows ?? []).filter((row) => row.kind === "tool");
    expect(tool).toMatchObject({ ok: false });
    expect(tool?.preview).toContain("没有结果");
  });

  it("marks the last turn running while streaming", () => {
    const [turn] = groupTurns(items, true);
    expect(turn?.running).toBe(true);
    expect(turn?.status).toBe("running");
    expect(turnLabel(turn!)).toContain("正在执行");
  });

  it("reports a stopped turn from its notice", () => {
    const [turn] = groupTurns(
      [
        { kind: "user", text: "写五千行" },
        { kind: "notice", text: "这一轮未完成：aborted" }
      ],
      false
    );
    expect(turn?.status).toBe("stopped");
    expect(turnLabel(turn!)).toContain("已停止");
  });

  it("starts a new turn on the next user message", () => {
    const turns = groupTurns([{ kind: "user", text: "一" }, { kind: "user", text: "二" }], false);
    expect(turns).toHaveLength(2);
    expect(turns[1]?.user).toBe("二");
  });
});

describe("duration", () => {
  it("formats milliseconds without noise", () => {
    expect(formatDuration(850)).toBe("850ms");
    expect(formatDuration(1234)).toBe("1.2s");
    expect(formatDuration(65_000)).toBe("1m5s");
  });

  it("counts whole seconds for the live clock", () => {
    expect(formatElapsed(-1)).toBe("0s");
    expect(formatElapsed(999)).toBe("0s");
    expect(formatElapsed(1000)).toBe("1s");
    expect(formatElapsed(59_900)).toBe("59s");
    expect(formatElapsed(65_000)).toBe("1m05s");
    expect(formatElapsed(3_665_000)).toBe("1h01m05s");
  });
});

describe("background receipts", () => {
  it("recognises a shell result that left a job running", () => {
    const receipt = backgroundReceiptOf('{"background":true,"jobId":"job-abc-1","pid":42,"tail":"x"}');
    expect(receipt).toEqual({ jobId: "job-abc-1", pid: 42, tail: "x" });
  });

  it("ignores ordinary results and malformed receipts", () => {
    expect(backgroundReceiptOf('{"exitCode":0,"stdout":"ok"}')).toBeUndefined();
    expect(backgroundReceiptOf('{"background":true}')).toBeUndefined();
    expect(backgroundReceiptOf('{"background":true,"jobId":')).toBeUndefined();
    expect(backgroundReceiptOf(undefined)).toBeUndefined();
  });
});
