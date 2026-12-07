import { describe, expect, it } from "vitest";
import { projectTranscript, toolChange, toolSummary } from "./transcript.js";
import type { SessionRecord } from "./types.js";

function record(seq: number, type: string, data: Record<string, unknown>): SessionRecord {
  return { type, seq, time: seq * 1000, data };
}

function oneTurn(): SessionRecord[] {
  return [
    record(1, "turn/user", { text: "加个表单", runId: "run-1" }),
    record(2, "turn/start", { runId: "run-1" }),
    record(3, "assistant/partial", {
      text: "我先看看。",
      thinking: "先读页面。\n\n再决定。",
      runId: "run-1",
      step: 0
    }),
    record(4, "tool/call", {
      runId: "run-1",
      step: 0,
      actionId: "call-1",
      toolName: "read_page",
      arguments: {},
      startedAt: "2026-12-07T00:00:00.000Z"
    }),
    record(5, "tool/result", {
      runId: "run-1",
      step: 0,
      actionId: "call-1",
      toolName: "read_page",
      success: true,
      result: { version: 1, title: "空页面", blocks: [] },
      meta: { kind: "page", title: "空页面", blocks: 0 },
      latencyMs: 12,
      startedAt: "2026-12-07T00:00:00.000Z",
      completedAt: "2026-12-07T00:00:00.012Z"
    }),
    record(6, "assistant/partial", { text: "已经加好了。", thinking: "", runId: "run-1", step: 1 }),
    record(7, "assistant/message", { text: "已经加好了。", runId: "run-1", step: 1 }),
    record(8, "turn/end", { runId: "run-1", status: "completed" })
  ];
}

describe("transcript projection", () => {
  it("orders thinking, narration and tool rows around the answer", () => {
    const sections = projectTranscript(oneTurn(), { running: false });
    expect(sections).toHaveLength(1);
    const turn = sections[0]?.kind === "turn" ? sections[0].turn : undefined;
    if (turn === undefined) throw new Error("missing turn");

    expect(turn.userText).toBe("加个表单");
    expect(turn.rows.map((row) => row.kind)).toEqual(["thinking", "narration", "tool"]);
    expect(turn.answer).toBe("已经加好了。");
    expect(turn.answerFinal).toBe(true);
    expect(turn.status).toBe("completed");
    expect(turn.stepCount).toBe(2);
    expect(turn.toolCount).toBe(1);

    const tool = turn.rows.find((row) => row.kind === "tool");
    expect(tool).toMatchObject({ toolName: "read_page", status: "ok", latencyMs: 12 });
  });

  it("shows the open step as a live answer and folds it on settle without a message", () => {
    const records = oneTurn().slice(0, 3);
    const live = projectTranscript(records, { running: true });
    const liveTurn = live[0]?.kind === "turn" ? live[0].turn : undefined;
    expect(liveTurn?.answer).toBe("我先看看。");
    expect(liveTurn?.answerFinal).toBe(false);
    expect(liveTurn?.rows.map((row) => row.kind)).toEqual(["thinking"]);

    const stopped = projectTranscript(records, { running: false });
    const stoppedTurn = stopped[0]?.kind === "turn" ? stopped[0].turn : undefined;
    expect(stoppedTurn?.status).toBe("stopped");
    expect(stoppedTurn?.answer).toBe("我先看看。");
  });

  it("summarizes tool arguments and tool-owned changes", () => {
    expect(toolSummary("apply_page_patch", { title: "俯卧撑", blocks: [1, 2] })).toBe(
      "俯卧撑 · 2 个区块"
    );
    expect(toolSummary("update_row", { table: "pushups", rowId: 3, values: { reps: 10 } })).toBe(
      "pushups #3 · reps"
    );
    expect(toolSummary("query_rows", { table: "pushups", limit: 20 })).toBe(
      "pushups · 最多 20 行"
    );
    expect(toolChange({ kind: "page", title: "俯卧撑", blocks: 2, blockTypes: ["form", "table"] })).toBe(
      "「俯卧撑」· 2 个区块 · form、table"
    );
    expect(toolChange({ kind: "rows", table: "pushups", total: 9, returned: 3 })).toBe(
      "pushups · 返回 3 / 共 9 行"
    );
  });
});
