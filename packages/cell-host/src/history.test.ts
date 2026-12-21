import { describe, expect, it } from "vitest";
import type { SessionRecord } from "@softlet/session";
import { historyDelta, historyItems, type HistoryDelta, type HistoryItem } from "./history.js";

function record(type: string, data: Record<string, unknown>, seq: number, time = 1000 + seq): SessionRecord {
  return { type, seq, time, data };
}

describe("history projection", () => {
  it("tells a sentence a request carried from one it never read", () => {
    const items = historyItems([
      record("turn/user", { text: "第一条 adr 是什么？" }, 1),
      record("message/user", { text: "简单一点", steer: true }, 2),
      record("message/user", { text: "顺便列个标题", steer: true }, 3),
      record("turn/request", { turnId: "t1", seqs: [3] }, 4),
      record("message/assistant", { text: "第一条是 ADR-5YTW36PZ" }, 5)
    ]);
    const steered = items.filter((item) => item.kind === "user" && item.steered === true);
    expect(steered.map((item) => [item.text, item.read])).toEqual([
      ["简单一点", false],
      ["顺便列个标题", true]
    ]);
  });

  it("places a carried sentence at the request that took it, not where it was said", () => {
    const items = historyItems([
      record("turn/user", { text: "改页脚" }, 1),
      record("message/user", { text: "顺便改标题", steer: true, turnId: "t1" }, 2),
      record("tool/call", { name: "read", arguments: { path: "agent.json" } }, 3),
      record("tool/result", { name: "read", ok: true, preview: "{}" }, 4),
      record("turn/request", { turnId: "t1", seqs: [2] }, 5),
      record("message/assistant", { text: "改好了" }, 6)
    ]);
    expect(items.map((item) => item.kind)).toEqual(["user", "tool", "tool", "user", "assistant"]);
    expect(items[3]).toMatchObject({
      kind: "user",
      seq: 2,
      text: "顺便改标题",
      steered: true,
      read: true
    });
  });

  it("tells an unread session apart from an old log", () => {
    // The record is written on every request, empty list included, so its mere
    // presence means "this host reports what it read". Without that, a session
    // whose every sentence went unread would look like a log from before the
    // record existed, and its sentences would be claimed as read.
    const items = historyItems([
      record("turn/user", { text: "第一条 adr 是什么？" }, 1),
      record("message/user", { text: "简单一点", steer: true }, 2),
      record("turn/request", { turnId: "t1", seqs: [] }, 3)
    ]);
    expect(items[1]).toMatchObject({ kind: "user", steered: true, read: false });
  });

  it("claims nothing when the log predates the record that answers it", () => {
    const items = historyItems([
      record("turn/user", { text: "改一下" }, 1),
      record("message/user", { text: "顺便改标题", steer: true }, 2)
    ]);
    expect(items[1]).toMatchObject({ kind: "user", steered: true });
    expect(items[1]).not.toHaveProperty("read");
  });

  it("concatenates streaming drafts until the message lands", () => {
    const items = historyItems([
      record("turn/user", { text: "写个 ping" }, 1),
      record("assistant/partial", { draftId: "r:0", text: "先看", thinking: "" }, 2),
      record("assistant/partial", { draftId: "r:0", text: "一下结构", thinking: "" }, 3),
      record("tool/call", { name: "read", arguments: { path: "agent.json" } }, 4),
      record("tool/result", { name: "read", ok: true, preview: "{}" }, 5)
    ]);

    expect(items.map((item) => item.kind)).toEqual(["user", "assistant", "tool", "tool"]);
    expect(items[1]).toMatchObject({ kind: "assistant", text: "先看一下结构", draft: true });
  });

  it("shows every context block, loaded or replaced", () => {
    const items = historyItems([
      record(
        "message/context",
        { block: "project_instructions", text: "<softlet:project_instructions>旧</softlet:project_instructions>", mode: "load" },
        1
      ),
      record(
        "message/context",
        { block: "project_instructions", text: '<softlet:update kind="project_instructions">新</softlet:update>', mode: "update" },
        2
      )
    ]);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      kind: "context",
      block: "project_instructions",
      label: "项目约定",
      mode: "load",
      text: "<softlet:project_instructions>旧</softlet:project_instructions>"
    });
    expect(items[1]).toMatchObject({ kind: "context", mode: "update" });
  });

  it("puts the frozen system prompt first, whatever the log order", () => {
    const items = historyItems([
      record("turn/start", { turnId: "t1", text: "嗨" }, 1),
      record("turn/user", { text: "嗨" }, 2),
      record("session/prompt", { text: "元规则", hash: "sha256:x" }, 3)
    ]);
    expect(items[0]).toMatchObject({ kind: "context", block: "system_prompt", title: "系统提示词", text: "元规则" });
    expect(items.find((item) => item.kind === "user")).toMatchObject({ kind: "user", text: "嗨" });
    expect(items.find((item) => item.kind === "turn")).toMatchObject({ kind: "turn", event: "start" });
  });

  it("shows only the newest prompt snapshot", () => {
    const items = historyItems([
      record("session/prompt", { text: "旧", hash: "sha256:1" }, 1),
      record("session/prompt", { text: "新", hash: "sha256:2" }, 2)
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ text: "新" });
  });

  it("keeps the name change a tool catalog replacement carries", () => {
    const items = historyItems([
      record(
        "message/context",
        {
          block: "tool_catalog",
          text: '<softlet:update kind="tool_catalog">目录</softlet:update>',
          mode: "update",
          change: { added: ["browser"], removed: ["edit"] }
        },
        1
      )
    ]);
    expect(items[0]).toMatchObject({ kind: "context", change: { added: ["browser"], removed: ["edit"] } });
  });

  it("shows a job event as its own context row", () => {
    const items = historyItems([
      record("message/context", { block: "job", text: '<softlet:event kind="job">x</softlet:event>', mode: "event" }, 1)
    ]);
    expect(items[0]).toMatchObject({ kind: "context", block: "job", label: "后台任务", mode: "event" });
  });

  it("keeps thinking before the text it belongs to", () => {
    const items = historyItems([
      record("assistant/partial", { draftId: "r:0", text: "答案", thinking: "想一下" }, 1)
    ]);
    expect(items.map((item) => item.kind)).toEqual(["thinking", "assistant"]);
    expect(items[0]).toMatchObject({ text: "想一下", draft: true });
  });

  it("shows the message once, and drops the draft it replaced", () => {
    const items = historyItems([
      record("assistant/partial", { draftId: "r:0", text: "半截", thinking: "" }, 1),
      record("message/assistant", { text: "完整答案", draftId: "r:0" }, 2)
    ]);
    expect(items.map((item) => item.kind)).toEqual(["assistant"]);
    expect(items[0]).toMatchObject({ text: "完整答案" });
    expect(items[0]?.draft).toBeUndefined();
  });

  it("keeps what the model said between two tool calls", () => {
    // This is the text a reload used to lose: it only ever existed in the
    // message, and the projection showed a message only through its turn.
    const items = historyItems([
      record("message/assistant", { text: "先看目录" }, 1),
      record("tool/call", { name: "shell", arguments: { command: "ls" } }, 2),
      record("tool/result", { name: "shell", ok: true, preview: "a b" }, 3),
      record("message/assistant", { text: "目录里有 a 和 b" }, 4),
      record("turn/assistant", { text: "目录里有 a 和 b" }, 5)
    ]);
    expect(items.map((item) => item.kind)).toEqual(["assistant", "tool", "tool", "assistant"]);
    expect(items.map((item) => item.text ?? item.preview)).toEqual(["先看目录", undefined, "a b", "目录里有 a 和 b"]);
  });

  it("shows an interrupted turn's answer even without turn/assistant", () => {
    const items = historyItems([
      record("message/assistant", { text: "写到一半", draftId: "r:0" }, 1),
      record("message/notice", { text: "这一轮已停止" }, 2)
    ]);
    expect(items.map((item) => item.kind)).toEqual(["assistant", "notice"]);
    expect(items[0]).toMatchObject({ text: "写到一半" });
  });

  it("does not swallow an identical answer in the next turn", () => {
    const items = historyItems([
      record("turn/start", { turnId: "t1" }, 1),
      record("turn/assistant", { text: "好的" }, 2),
      record("turn/start", { turnId: "t2" }, 3),
      record("turn/assistant", { text: "好的" }, 4)
    ]);
    expect(items.filter((item) => item.kind === "assistant").map((item) => item.text)).toEqual(["好的", "好的"]);
  });

  it("keeps a later draft when an earlier message finished", () => {
    const items = historyItems([
      record("assistant/partial", { draftId: "r:0", text: "旧", thinking: "" }, 1),
      record("message/assistant", { text: "旧答案", draftId: "r:0" }, 2),
      record("tool/call", { name: "write", arguments: { path: "a.ts" } }, 3),
      record("tool/result", { name: "write", ok: true, preview: "ok" }, 4),
      record("assistant/partial", { draftId: "r:1", text: "新", thinking: "" }, 5)
    ]);
    expect(items.map((item) => item.kind)).toEqual(["assistant", "tool", "tool", "assistant"]);
    expect(items[0]).toMatchObject({ text: "旧答案" });
    expect(items[3]).toMatchObject({ text: "新", draft: true });
  });

  it("survives a turn that stopped mid-stream", () => {
    const items = historyItems([
      record("turn/user", { text: "写五千行" }, 1),
      record("assistant/partial", { draftId: "r:0", text: "第一行\n第二", thinking: "" }, 2),
      record("message/notice", { text: "这一轮已停止：aborted" }, 3)
    ]);
    expect(items.map((item) => item.kind)).toEqual(["user", "assistant", "notice"]);
    expect(items[1]).toMatchObject({ text: "第一行\n第二" });
  });

  it("keeps the reasoning of a finished message before the answer", () => {
    const items = historyItems([
      record("turn/user", { text: "想一下" }, 1),
      record("message/assistant", { text: "答案", reasoning: "先算一下", draftId: "r:0" }, 2),
      record("turn/assistant", { text: "答案" }, 3)
    ]);
    expect(items.map((item) => item.kind)).toEqual(["user", "thinking", "assistant"]);
    expect(items[1]).toMatchObject({ text: "先算一下" });
    expect(items[2]).toMatchObject({ text: "答案" });
  });

  it("marks the continuation a resume writes, and leaves the half as a draft", () => {
    const items = historyItems([
      record("turn/user", { text: "写一段" }, 1),
      record("assistant/partial", { draftId: "run-a:0", text: "写到一半", thinking: "" }, 2),
      record("turn/interrupt", { turnId: "t1", reason: "crash" }, 3),
      record("turn/end", { turnId: "t1", status: "interrupted", reason: "crash" }, 4),
      record("turn/resume", { turnId: "t1", attempt: 1 }, 5),
      record("assistant/partial", { draftId: "run-b:0", text: "，接着写完。", thinking: "" }, 6)
    ]);
    // Two assistant items: the interrupted half, then what the resume wrote.
    const assistants = items.filter((item) => item.kind === "assistant");
    expect(assistants[0]).toMatchObject({ text: "写到一半", draft: true });
    expect(assistants[0]?.resumed).toBeUndefined();
    expect(assistants[1]).toMatchObject({ text: "，接着写完。", draft: true, resumed: true });
    expect(items.filter((item) => item.kind === "turn").map((item) => item.event)).toEqual([
      "interrupt",
      "end",
      "resume"
    ]);
  });

  it("names old call and result records from the message stream", () => {
    // These logs were written before `tool/*` records carried an id, so a
    // parallel batch can only be paired by what the messages say.
    const items = historyItems([
      record("message/user", { text: "查两处" }, 1),
      record(
        "message/assistant",
        { text: "", toolCalls: [{ id: "c1", name: "shell", arguments: { command: "grep" } }, { id: "c2", name: "shell", arguments: { command: "sed" } }] },
        2
      ),
      record("tool/call", { name: "shell", arguments: { command: "grep" } }, 3),
      record("tool/call", { name: "shell", arguments: { command: "sed" } }, 4),
      record("tool/result", { name: "shell", ok: true, preview: "grep out" }, 5),
      record("tool/result", { name: "shell", ok: true, preview: "sed out" }, 6),
      record("message/tool", { toolCallId: "c1", name: "shell", text: "grep out" }, 7),
      record("message/tool", { toolCallId: "c2", name: "shell", text: "sed out" }, 8)
    ]);
    const tools = items.filter((item) => item.kind === "tool");
    expect(tools.map((tool) => [tool.phase, tool.toolCallId, tool.arguments])).toEqual([
      ["call", "c1", { command: "grep" }],
      ["call", "c2", { command: "sed" }],
      ["result", "c1", undefined],
      ["result", "c2", undefined]
    ]);
  });

  it("leaves a result unnamed when no message claims it", () => {
    const items = historyItems([
      record("tool/call", { name: "shell", arguments: { command: "ls" } }, 1),
      record("tool/result", { name: "shell", ok: true, preview: "a" }, 2)
    ]);
    expect(items.every((item) => item.toolCallId === undefined)).toBe(true);
  });

  it("does not turn a thinking-only draft into an empty answer bubble", () => {
    // Every model step starts as reasoning with no text yet; an empty bubble
    // here would show up under each thinking block and carry the "interrupted"
    // mark whenever the page thinks the turn is over.
    const items = historyItems([
      record("turn/start", { turnId: "t1", text: "改点东西" }, 1),
      record("turn/user", { text: "改点东西" }, 2),
      record("assistant/partial", { draftId: "run:0", text: "", thinking: "先看看结构" }, 3),
      record("assistant/partial", { draftId: "run:0", text: "", thinking: "，再动手" }, 4)
    ]);
    const visible = items.filter((item) => item.kind !== "turn");
    expect(visible.map((item) => item.kind)).toEqual(["user", "thinking"]);
    expect(visible[1]).toMatchObject({ text: "先看看结构，再动手", draft: true });
  });

  it("adds the bubble once the draft has text, below its thinking", () => {
    const items = historyItems([
      record("assistant/partial", { draftId: "run:0", text: "", thinking: "想一想" }, 1),
      record("assistant/partial", { draftId: "run:0", text: "答案是", thinking: "" }, 2)
    ]);
    expect(items.map((item) => item.kind)).toEqual(["thinking", "assistant"]);
    expect(items[1]).toMatchObject({ text: "答案是", draft: true });
  });

  it("keeps the bubble before a thinking chunk that arrives later", () => {
    const items = historyItems([
      record("assistant/partial", { draftId: "run:0", text: "先说话", thinking: "" }, 1),
      record("assistant/partial", { draftId: "run:0", text: "", thinking: "又想了一下" }, 2)
    ]);
    expect(items.map((item) => item.kind)).toEqual(["thinking", "assistant"]);
    expect(items[0]).toMatchObject({ text: "又想了一下" });
    expect(items[1]).toMatchObject({ text: "先说话" });
  });

  it("keeps the id a record already carries", () => {
    // `tool/*` records name a call by its action id; the message stream names
    // it by the provider's tool call id. Overwriting one with the other makes
    // every row in a batch miss its result.
    const items = historyItems([
      record(
        "message/assistant",
        {
          text: "",
          toolCalls: [
            { id: "call_00_a", name: "shell", arguments: { command: "grep" } },
            { id: "call_01_b", name: "shell", arguments: { command: "sed" } }
          ]
        },
        1
      ),
      record("tool/call", { toolCallId: "action-1", name: "shell", arguments: { command: "grep" } }, 2),
      record("tool/call", { toolCallId: "action-2", name: "shell", arguments: { command: "sed" } }, 3),
      record("tool/result", { toolCallId: "action-1", name: "shell", ok: true, preview: "grep out" }, 4),
      record("tool/result", { toolCallId: "action-2", name: "shell", ok: true, preview: "sed out" }, 5),
      record("message/tool", { toolCallId: "call_00_a", name: "shell", text: "grep out" }, 6),
      record("message/tool", { toolCallId: "call_01_b", name: "shell", text: "sed out" }, 7)
    ]);
    const tools = items.filter((item) => item.kind === "tool");
    expect(tools.map((tool) => tool.toolCallId)).toEqual(["action-1", "action-2", "action-1", "action-2"]);
  });

  it("lines up a batch written half by the old code", () => {
    const items = historyItems([
      record(
        "message/assistant",
        {
          text: "",
          toolCalls: [
            { id: "call_00_a", name: "shell", arguments: {} },
            { id: "call_01_b", name: "shell", arguments: {} }
          ]
        },
        1
      ),
      // The first call predates ids, the second has one.
      record("tool/call", { name: "shell", arguments: {} }, 2),
      record("tool/call", { toolCallId: "action-2", name: "shell", arguments: {} }, 3),
      record("tool/result", { name: "shell", ok: true, preview: "a" }, 4),
      record("tool/result", { toolCallId: "action-2", name: "shell", ok: true, preview: "b" }, 5),
      record("message/tool", { toolCallId: "call_00_a", name: "shell", text: "a" }, 6),
      record("message/tool", { toolCallId: "call_01_b", name: "shell", text: "b" }, 7)
    ]);
    const tools = items.filter((item) => item.kind === "tool");
    expect(tools.map((tool) => tool.toolCallId)).toEqual(["call_00_a", "action-2", "call_00_a", "action-2"]);
  });
});

/**
 * What the page does with a delta: keep the body it already has up to the
 * server's prefix, replace everything after it, and take the head whole.
 */
function merge(previous: HistoryItem[], previousHeadLength: number, delta: HistoryDelta): HistoryItem[] {
  return [...delta.head, ...previous.slice(previousHeadLength).slice(0, delta.prefix), ...delta.items];
}

describe("history delta", () => {
  const firstTurn: SessionRecord[] = [
    record("turn/start", { turnId: "t1" }, 1),
    record("turn/user", { text: "改页脚" }, 2),
    record("tool/call", { toolCallId: "a1", name: "read", arguments: { path: "a" } }, 3),
    record("tool/result", { toolCallId: "a1", name: "read", ok: true, preview: "x" }, 4),
    record("message/tool", { toolCallId: "c1", name: "read", text: "x" }, 5),
    record("message/assistant", { text: "改好了" }, 6),
    record("turn/end", { turnId: "t1", status: "done" }, 7)
  ];

  it("returns the whole body when no cursor is given", () => {
    const delta = historyDelta(firstTurn);
    expect(delta.prefix).toBe(0);
    expect(delta.head).toEqual([]);
    expect(delta.items).toEqual(historyItems(firstTurn));
    expect(delta.cursor).toBe(7);
  });

  it("reuses everything up to a completed turn and sends only the tail", () => {
    const records: SessionRecord[] = [
      ...firstTurn,
      record("turn/start", { turnId: "t2" }, 8),
      record("turn/user", { text: "再改标题" }, 9),
      record("message/assistant", { text: "改好了" }, 10),
      record("turn/end", { turnId: "t2", status: "done" }, 11)
    ];
    const before = historyDelta(records.slice(0, 7));
    const delta = historyDelta(records, before.cursor);
    expect(delta.prefix).toBe(before.items.length);
    expect(delta.items.length).toBeGreaterThan(0);
    expect(merge([...before.head, ...before.items], before.head.length, delta)).toEqual(historyItems(records));
  });

  it("stops at the last completed turn when the cursor is mid-turn", () => {
    const records: SessionRecord[] = [
      ...firstTurn,
      record("turn/start", { turnId: "t2" }, 8),
      record("turn/user", { text: "再改标题" }, 9),
      record("assistant/partial", { draftId: "r:0", text: "先看", thinking: "想" }, 10)
    ];
    const before = historyDelta(records.slice(0, 7));
    const delta = historyDelta(records, before.cursor);
    expect(delta.prefix).toBe(before.items.length);
    expect(delta.cursor).toBe(10);
    expect(merge([...before.head, ...before.items], before.head.length, delta)).toEqual(historyItems(records));
  });

  it("replaces the whole body when no turn has completed yet", () => {
    const records: SessionRecord[] = [
      record("turn/start", { turnId: "t1" }, 1),
      record("turn/user", { text: "嗨" }, 2)
    ];
    const delta = historyDelta(records, 2);
    expect(delta.prefix).toBe(0);
    expect(delta.items).toEqual(historyItems(records));
  });

  it("does not reuse a boundary where a result is still waiting for its message", () => {
    // The `message/tool` after the boundary names the earlier result, so the
    // row before the boundary can still change: nothing before it is final.
    const records: SessionRecord[] = [
      record("turn/start", { turnId: "t1" }, 1),
      record("turn/user", { text: "跑一下" }, 2),
      record("tool/call", { name: "shell", arguments: { command: "ls" } }, 3),
      record("tool/result", { name: "shell", ok: true, preview: "a" }, 4),
      record("turn/end", { turnId: "t1", status: "done" }, 5),
      record("message/tool", { toolCallId: "c1", name: "shell", text: "a" }, 6)
    ];
    const delta = historyDelta(records, 5);
    expect(delta.prefix).toBe(0);
    expect(delta.items).toEqual(historyItems(records));
  });

  it("keeps the prompt in the head, so a new snapshot never shifts the prefix", () => {
    const records: SessionRecord[] = [
      ...firstTurn,
      record("session/prompt", { text: "元规则", hash: "sha256:x" }, 8),
      record("turn/start", { turnId: "t2" }, 9),
      record("turn/user", { text: "下一轮" }, 10)
    ];
    const before = historyDelta(records.slice(0, 7));
    expect(before.head).toEqual([]);
    const delta = historyDelta(records, before.cursor);
    expect(delta.head).toHaveLength(1);
    expect(delta.head[0]).toMatchObject({ block: "system_prompt", text: "元规则" });
    expect(delta.prefix).toBe(before.items.length);
    expect(merge([...before.head, ...before.items], before.head.length, delta)).toEqual(historyItems(records));
  });

  it("keeps a steering sentence placed at a later request in the tail", () => {
    const records: SessionRecord[] = [
      ...firstTurn,
      record("turn/start", { turnId: "t2" }, 8),
      record("turn/user", { text: "下一轮" }, 9),
      record("message/user", { text: "顺便", steer: true, turnId: "t2" }, 10),
      record("turn/request", { turnId: "t2", seqs: [10] }, 11),
      record("turn/end", { turnId: "t2", status: "done" }, 12)
    ];
    const before = historyDelta(records.slice(0, 7));
    const delta = historyDelta(records, before.cursor);
    expect(delta.prefix).toBe(before.items.length);
    expect(merge([...before.head, ...before.items], before.head.length, delta)).toEqual(historyItems(records));
    const steered = delta.items.find((item) => item.kind === "user" && item.steered === true);
    expect(steered).toMatchObject({ text: "顺便", read: true });
  });
});
