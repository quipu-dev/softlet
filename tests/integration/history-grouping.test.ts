/**
 * The integration between the server's history projection and the shell's turn
 * grouping. It lives under `tests/integration` because each package must stay
 * inside its own boundary: `cell-host` projects records, `shell` groups items,
 * and this test is the only place both are imported together.
 */
import { describe, expect, it } from "vitest";
import type { SessionRecord } from "@softlet/session";
import { historyItems } from "../../packages/cell-host/src/history.js";
import { groupTurns, rowsOfTurn } from "../../packages/shell/src/transcript.js";

function record(type: string, data: Record<string, unknown>, seq: number, time = 1000 + seq): SessionRecord {
  return { type, seq, time, data };
}

describe("history grouping", () => {
  it("stays paired when the page re-reads a finished turn", () => {
    // The whole path a reload takes: records → items → rows. A batch whose
    // ids drifted apart shows as one row per call plus one empty row per
    // result, which is how this bug looked in the transcript.
    const records = [
      record("turn/user", { text: "查两处" }, 1),
      record("message/user", { text: "查两处" }, 2),
      record(
        "message/assistant",
        {
          text: "",
          toolCalls: [
            { id: "call_00_a", name: "shell", arguments: { command: "grep nginx" } },
            { id: "call_01_b", name: "shell", arguments: { command: "sed -n 1,20p" } }
          ]
        },
        3
      ),
      record("tool/call", { toolCallId: "action-1", name: "shell", arguments: { command: "grep nginx" } }, 4),
      record("tool/call", { toolCallId: "action-2", name: "shell", arguments: { command: "sed -n 1,20p" } }, 5),
      record("tool/result", { toolCallId: "action-1", name: "shell", ok: true, preview: "nginx.conf" }, 6),
      record("tool/result", { toolCallId: "action-2", name: "shell", ok: true, preview: "1: 前二十行" }, 7),
      record("message/tool", { toolCallId: "call_00_a", name: "shell", text: "nginx.conf" }, 8),
      record("message/tool", { toolCallId: "call_01_b", name: "shell", text: "1: 前二十行" }, 9)
    ];
    const [turn] = groupTurns(historyItems(records) as never, false);
    const rows = rowsOfTurn(turn).filter((row) => row.kind === "tool");
    expect(rows.map((row) => [row.summary, row.ok, row.preview])).toEqual([
      ["grep nginx", true, "nginx.conf"],
      ["sed -n 1,20p", true, "1: 前二十行"]
    ]);
  });

  it("keeps a restart-interrupted turn stopped through history reload", () => {
    const records = [
      record("turn/start", { turnId: "t1", text: "重启一下" }, 1),
      record("message/user", { text: "重启一下" }, 2),
      record("turn/user", { text: "重启一下" }, 3),
      record("turn/end", { turnId: "t1", status: "interrupted", reason: "restart" }, 4)
    ];
    const [stoppedTurn] = groupTurns(historyItems(records) as never, false);
    expect(stoppedTurn?.status).toBe("stopped");
    expect(stoppedTurn?.reason).toBe("restart");

    const abandoned = [
      ...records,
      record("turn/abandon", { turnId: "t1", reason: "limit" }, 5)
    ];
    const [stopped] = groupTurns(historyItems(abandoned) as never, false);
    expect(stopped?.status).toBe("stopped");
    expect(stopped?.reason).toBe("limit");

    const reused = [
      ...records,
      record("turn/resume", { turnId: "t1", attempt: 1, mode: "force" }, 5)
    ];
    const [running] = groupTurns(historyItems(reused) as never, true);
    expect(running?.status).toBe("running");
  });
});
