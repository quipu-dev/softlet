import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FakePlanner, type Action } from "@softlet/kernel";
import { createHostServer } from "../../apps/host/src/server.js";

/**
 * M1 acceptance: one sentence grows a page, the write is approved, a record is
 * submitted, and both the page and the data survive a host restart.
 *
 * The approval is deliberately answered *after* the restart: that exercises the
 * durable StateStore, the persisted run metadata and the pending approval, not
 * just the SQLite file.
 */
const home = mkdtempSync(join(tmpdir(), "softlet-e2e-"));

const formPage: Action = {
  id: "a1",
  type: "tool_call",
  toolName: "apply_page_patch",
  arguments: {
    title: "俯卧撑打卡",
    blocks: [
      {
        type: "form",
        title: "记一组",
        table: "pushups",
        submitLabel: "保存",
        fields: [
          { name: "reps", label: "组数", kind: "number", required: true },
          { name: "at", label: "时间", kind: "datetime", required: true },
          { name: "note", label: "备注", kind: "text" }
        ]
      },
      {
        type: "table",
        title: "最近记录",
        table: "pushups",
        pageSize: 20,
        columns: [
          { name: "reps", label: "组数" },
          { name: "at", label: "时间" },
          { name: "note", label: "备注" }
        ]
      }
    ]
  },
  createdAt: "2026-12-07T00:00:00.000Z"
};

const finalAnswer: Action = {
  id: "a2",
  type: "final_answer",
  content: "已经加好了打卡表单和最近记录。",
  createdAt: "2026-12-07T00:00:01.000Z"
};

const servers: Server[] = [];

// One planner across restarts, like a real provider: the queue stands in for
// "which step the conversation reached", not for process memory.
const planner = new FakePlanner([structuredClone(formPage), structuredClone(finalAnswer)]);

async function start(): Promise<{ baseUrl: string; server: Server }> {
  const server = createHostServer({
    home,
    planner,
    plannerInfo: { kind: "script" },
    webRoot: join(home, "no-ui")
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${address.port}`, server };
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  );
}

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("M1 growth loop", () => {
  it("grows, approves after a restart, stores a record and keeps it", async () => {
    const first = await start();

    const created = (await (
      await fetch(`${first.baseUrl}/api/instances`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "俯卧撑" })
      })
    ).json()) as { instance: { id: string } };

    const run = (await (
      await fetch(`${first.baseUrl}/api/instances/${created.instance.id}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "我想每天做 100 个俯卧撑，帮我记组数和时间" })
      })
    ).json()) as {
      runId: string;
      status: string;
      approval?: { id: string; toolName: string };
    };

    expect(run.status).toBe("waiting_for_approval");
    expect(run.approval?.toolName).toBe("apply_page_patch");

    // Restart: a fresh process has no in-memory run state, only the instance folder.
    await close(first.server);
    const second = await start();

    const approved = (await (
      await fetch(`${second.baseUrl}/api/instances/${created.instance.id}/approvals`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId: run.runId, decision: "approved" })
      })
    ).json()) as { status: string; output?: string };

    expect(approved.status).toBe("completed");
    expect(approved.output).toContain("打卡");

    const page = (await (
      await fetch(`${second.baseUrl}/api/instances/${created.instance.id}`)
    ).json()) as { page: { blocks: { type: string }[] }; tables: { table: string }[] };

    expect(page.page.blocks.map((block) => block.type)).toEqual(["form", "table"]);
    expect(page.tables.map((table) => table.table)).toEqual(["pushups"]);

    const stored = await fetch(`${second.baseUrl}/api/instances/${created.instance.id}/data/pushups`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reps: 100, at: "2026-12-07T08:00:00.000Z", note: "第一组" })
    });
    expect(stored.status).toBe(201);

    await close(second.server);
    const third = await start();
    const list = (await (
      await fetch(`${third.baseUrl}/api/instances/${created.instance.id}/data/pushups`)
    ).json()) as { items: { reps: number; note: string }[]; total: number };

    expect(list.total).toBe(1);
    expect(list.items[0]).toMatchObject({ reps: 100, note: "第一组" });

    // The turn is a readable record stream, not just kernel state: it survives
    // the restarts and does not duplicate events replayed across them.
    const session = (await (
      await fetch(`${third.baseUrl}/api/instances/${created.instance.id}/session`)
    ).json()) as { session: { records: { type: string }[] } };
    const types = session.session.records.map((record) => record.type);

    expect(types).toContain("turn/user");
    expect(types).toContain("tool/call");
    expect(types).toContain("approval/requested");
    expect(types).toContain("approval/resolved");
    expect(types.filter((type) => type === "turn/end")).toHaveLength(1);

    await close(third.server);
  });
});
