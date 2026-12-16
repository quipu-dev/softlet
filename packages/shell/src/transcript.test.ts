import { describe, expect, it } from "vitest";
import type { Item } from "./types.js";
import { answersOfTurn, backgroundReceiptOf, formatDuration, formatElapsed, groupTurns, latestCompletedParagraphFirstLine, placeContextRow, reasoningText, rowsOfTurn, saidsOfTurn, thinkingSummary, toolSummary, turnLabel, turnLabelEntries, turnLabelParts } from "./transcript.js";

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

  it("keeps every piece of the answer out of the folded process", () => {
    const [turn] = groupTurns(items, false);
    expect(turn?.user).toBe("加个 ping");
    // Text said between two tool calls is a bubble, not a row: it splits the
    // process area and stays where it was said.
    expect(answersOfTurn(turn)).toEqual([
      { text: "中间说明", time: 1400 },
      { text: "做好了", time: 2000 }
    ]);
    expect(rowsOfTurn(turn).map((row) => row.kind)).toEqual(["thinking", "tool", "tool"]);
    expect(
      turn?.pieces.map((piece) =>
        piece.kind === "row" ? `row:${piece.row.kind}` : piece.kind === "answer" ? "answer" : "said"
      )
    ).toEqual(["row:thinking", "row:tool", "answer", "row:tool", "answer"]);
    expect(turn?.steps).toBe(2);
    expect(turn?.tools).toEqual(["read", "write"]);
    expect(turn?.status).toBe("done");
  });

  it("keeps a mid-turn sentence inside the turn it interrupted", () => {
    const turns = groupTurns(
      [
        { kind: "user", text: "加个 ping", time: 1000 },
        { kind: "assistant", text: "先做一半", time: 1100 },
        { kind: "user", text: "顺便改标题", steered: true, time: 1200 },
        { kind: "assistant", text: "都做完了", time: 1300 }
      ],
      false
    );
    expect(turns).toHaveLength(1);
    expect(turns[0]?.user).toBe("加个 ping");
    // The sentence is a row of its own, in the place it was said: that row is
    // what splits the process area into the block before and the block after.
    // Two bubbles with the sentence between them, and no process rows at all.
    expect(rowsOfTurn(turns[0]!)).toEqual([]);
    expect(saidsOfTurn(turns[0]!)).toEqual([{ text: "顺便改标题", time: 1200 }]);
    expect(answersOfTurn(turns[0]!)).toEqual([
      { text: "先做一半", time: 1100 },
      { text: "都做完了", time: 1300 }
    ]);
  });

  it("keeps a sentence no request read out of the work it did not influence", () => {
    const [turn] = groupTurns(
      [
        { kind: "user", text: "第一条 adr 是什么？", time: 1000 },
        { kind: "tool", phase: "call", name: "shell", arguments: { command: "ls docs/adr" }, toolCallId: "c1", time: 1100 },
        { kind: "tool", phase: "result", name: "shell", ok: true, preview: "{}", toolCallId: "c1", time: 1200 },
        // Delivered while the model was already writing: no request carried it.
        { kind: "user", text: "简单一点", steered: true, read: false, time: 1300 },
        { kind: "assistant", text: "第一条是 ADR-5YTW36PZ…", time: 1400 }
      ],
      false
    );
    // Not a boundary: the rows stay one stretch, and the sentence is shown
    // under the answer instead of above it.
    expect(rowsOfTurn(turn).map((row) => row.kind)).toEqual(["tool"]);
    expect(saidsOfTurn(turn)).toEqual([]);
    expect(turn?.unread).toEqual([{ text: "简单一点", time: 1300 }]);
    expect(answersOfTurn(turn)).toEqual([{ text: "第一条是 ADR-5YTW36PZ…", time: 1400 }]);
  });

  it("splits the area once a request has carried the sentence", () => {
    const [turn] = groupTurns(
      [
        { kind: "user", text: "第一条 adr 是什么？", time: 1000 },
        { kind: "tool", phase: "call", name: "shell", arguments: { command: "ls docs/adr" }, toolCallId: "c1", time: 1100 },
        { kind: "tool", phase: "result", name: "shell", ok: true, preview: "{}", toolCallId: "c1", time: 1200 },
        { kind: "user", text: "简单一点", steered: true, read: true, time: 1300 },
        { kind: "assistant", text: "第一条是 ADR-5YTW36PZ…", time: 1400 }
      ],
      false
    );
    expect(rowsOfTurn(turn).map((row) => row.kind)).toEqual(["tool"]);
    expect(saidsOfTurn(turn)).toEqual([{ text: "简单一点", time: 1300 }]);
    expect(turn?.unread).toEqual([]);
  });

  it("puts a loaded block above the prompt it was installed for", () => {
    const prompt: Item = { kind: "user", text: "让会话可以改名", time: 2000 };
    const load = (block: string): Extract<Item, { kind: "context" }> => ({
      kind: "context",
      block,
      label: block === "cell_identity" ? "细胞身份" : "工具目录",
      mode: "load",
      text: `<softlet:${block}>…</softlet:${block}>`,
      time: 1000
    });
    // The load is written before the prompt but reaches the page after it, so
    // it has to be placed above, in load order — not appended below.
    const first = placeContextRow([prompt], load("cell_identity"));
    const second = placeContextRow(first, load("tool_catalog"));
    expect(second.map((item) => (item.kind === "context" ? item.block : "prompt"))).toEqual([
      "cell_identity",
      "tool_catalog",
      "prompt"
    ]);
    // A replacement happened mid-turn and belongs where it happened.
    const update: Item = { kind: "context", block: "project_instructions", label: "项目约定", mode: "update", text: "x" };
    expect(placeContextRow(second, update).at(-1)).toBe(update);
  });

  it("folds a context block into a row that says what it is", () => {
    const [turn] = groupTurns(
      [
        { kind: "user", text: "改一下", time: 1000 },
        {
          kind: "context",
          block: "tool_catalog",
          label: "工具目录",
          mode: "update",
          text: '<softlet:update kind="tool_catalog">目录</softlet:update>',
          change: { added: ["browser"], removed: [] },
          time: 1100
        }
      ],
      false
    );
    // Context is a process row like any other: it folds with the turn.
    const row = rowsOfTurn(turn)[0];
    expect(row?.kind).toBe("context");
    if (row?.kind !== "context") throw new Error("expected a context row");
    expect(row.title).toBe("工具目录已更新");
    expect(row.summary).toBe("新增 browser");
    expect(row.text).toContain("<softlet:update");
  });

  it("marks the prompt-less turn that only carries loads", () => {
    const [loadTurn, first] = groupTurns(
      [
        { kind: "context", block: "cell_identity", label: "细胞身份", mode: "load", text: "身份" },
        { kind: "context", block: "system_prompt", label: "系统提示词", title: "系统提示词", mode: "load", text: "元规则" },
        { kind: "user", text: "嗨", time: 1000 }
      ],
      false
    );
    expect(loadTurn?.loadOnly).toBe(true);
    expect(loadTurn?.user).toBeUndefined();
    expect(rowsOfTurn(loadTurn!).map((row) => (row.kind === "context" ? row.title : row.kind))).toEqual([
      "细胞身份已装载",
      "系统提示词"
    ]);
    // The turn a person started is not a load turn.
    expect(first?.loadOnly).toBe(false);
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
    expect(answersOfTurn(turn)).toEqual([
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
    const tool = rowsOfTurn(turn).find((row): row is Extract<typeof row, { kind: "tool" }> => row.kind === "tool");
    expect(tool).toMatchObject({ name: "shell", output: "a\nb\n", ok: true, preview: "a\nb" });
  });

  it("pairs a call with its result", () => {
    const [turn] = groupTurns(items, false);
    const tools = rowsOfTurn(turn).filter((row) => row.kind === "tool");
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
    const tools = rowsOfTurn(turn).filter((row) => row.kind === "tool");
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
    const tools = rowsOfTurn(turn).filter((row) => row.kind === "tool");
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
    const tools = rowsOfTurn(turn).filter((row) => row.kind === "tool");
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
    const [tool] = rowsOfTurn(turn).filter((row) => row.kind === "tool");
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

  it("marks a restart-interrupted turn stopped, not pending: the next process never continues it", () => {
    const [turn] = groupTurns(
      [
        { kind: "turn", event: "start", time: 1000 },
        { kind: "user", text: "重启一下", time: 1000 },
        { kind: "thinking", text: "准备重启", time: 1100 },
        { kind: "notice", text: "这一轮因重启结束；重启后不会自动续跑，可以手动继续。", time: 1200 },
        { kind: "turn", event: "end", status: "interrupted", reason: "restart", time: 1200 }
      ],
      false
    );
    expect(turn?.status).toBe("stopped");
    expect(turn?.running).toBe(false);
    expect(turn?.reason).toBe("restart");
    expect(turnLabel(turn!)).toContain("未续跑");
    expect(turnLabel(turn!)).not.toContain("等待续跑");
    expect(turnLabel(turn!)).not.toContain("已完成");
  });

  it("continues the same turn after a resume and folds it only on a terminal end", () => {
    const [resumed] = groupTurns(
      [
        { kind: "turn", event: "start", time: 1000 },
        { kind: "user", text: "继续", time: 1000 },
        { kind: "turn", event: "end", status: "interrupted", reason: "restart", time: 1100 },
        { kind: "turn", event: "resume", time: 1200 }
      ],
      true
    );
    expect(resumed?.status).toBe("running");
    expect(turnLabel(resumed!)).toContain("正在执行");

    const [finished] = groupTurns(
      [
        { kind: "turn", event: "start", time: 1000 },
        { kind: "user", text: "继续", time: 1000 },
        { kind: "turn", event: "end", status: "interrupted", reason: "restart", time: 1100 },
        { kind: "turn", event: "resume", time: 1200 },
        { kind: "turn", event: "end", status: "done", time: 1300 }
      ],
      false
    );
    expect(finished?.status).toBe("done");
    expect(turnLabel(finished!)).toContain("已完成");
  });

  it("reports a skipped continuation from its structured decision", () => {
    const [turn] = groupTurns(
      [
        { kind: "turn", event: "start", time: 1000 },
        { kind: "user", text: "继续", time: 1000 },
        { kind: "turn", event: "end", status: "interrupted", reason: "restart", time: 1100 },
        { kind: "turn", event: "abandon", reason: "limit", time: 1200 }
      ],
      false
    );
    expect(turn?.status).toBe("stopped");
    expect(turn?.reason).toBe("limit");
    expect(turnLabel(turn!)).toContain("未续跑");
  });

  it("treats an open new-format turn as pending until the host confirms it runs", () => {
    const items: Item[] = [
      { kind: "turn", event: "start", time: 1000 },
      { kind: "user", text: "跑一下", time: 1000 },
      { kind: "tool", phase: "call", name: "shell", arguments: { command: "sleep 99" }, time: 1100 }
    ];
    const [idle] = groupTurns(items, false);
    expect(idle?.status).toBe("pending");
    const [live] = groupTurns(items, true);
    expect(live?.status).toBe("running");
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

describe("turn label parts", () => {
  it("keeps each fact separate so the view draws separators as layout", () => {
    const turn = {
      index: 0,
      status: "done" as const,
      startedAt: 0,
      endedAt: 4_000,
      steps: 2,
      tools: ["read"],
      pieces: [],
      unread: []
    };
    const parts = turnLabelParts(turn as never);
    expect(parts).toEqual(["已完成", "4.0s", "2 步", "读取"]);
    expect(parts.join(" | ")).not.toContain(" · ");
  });

  it("marks the tool list as the part that shrinks first", () => {
    const turn = {
      index: 0,
      status: "done" as const,
      startedAt: 0,
      endedAt: 4_000,
      steps: 96,
      tools: ["shell", "edit", "write"],
      pieces: [],
      unread: []
    };
    expect(turnLabelEntries(turn as never)).toEqual([
      { text: "已完成", kind: "state" },
      { text: "4.0s", kind: "duration" },
      { text: "96 步", kind: "steps" },
      { text: "命令、编辑、写入", kind: "tools" }
    ]);
  });
});
