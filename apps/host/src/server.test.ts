import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createScriptPlanner } from "@softlet/planner";
import { applyPatch } from "@softlet/schema";
import { openInstance } from "@softlet/store";
import { createHostServer } from "./server.js";

let server: Server;
let baseUrl: string;
let home: string;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "softlet-host-"));
  server = createHostServer({
    home,
    planner: createScriptPlanner(),
    plannerInfo: { kind: "script" },
    webRoot: join(home, "no-ui")
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  );
});

async function call<T>(path: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) }
  });
  const text = await response.text();
  return { status: response.status, body: (text === "" ? undefined : JSON.parse(text)) as T };
}

async function newInstance(name: string): Promise<string> {
  const created = await call<{ instance: { id: string } }>("/api/instances", {
    method: "POST",
    body: JSON.stringify({ name })
  });
  return created.body.instance.id;
}

/** Seeds a page directly, the way the growth loop eventually would. */
function seedPage(id: string, title: string): void {
  const instance = openInstance(home, id);
  const result = applyPatch(instance.page(), {
    title,
    blocks: [
      {
        type: "form",
        title: "记一条",
        table: "pushups",
        submitLabel: "保存",
        fields: [
          { name: "reps", label: "组数", kind: "number" },
          { name: "note", label: "备注", kind: "text" }
        ]
      }
    ]
  });
  if (!result.ok) throw new Error(result.errors.join("; "));
  instance.savePage(result.page, "seed");
}

describe("host server", () => {
  it("reports planner, versions and storage root", async () => {
    const { status, body } = await call<{
      ok: boolean;
      kind: string;
      home: string;
      versions: Record<string, number | string>;
    }>("/health");

    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, kind: "script", home });
    expect(body.versions.kernel).toBe("0.9.0");
  });

  it("creates an instance with an empty page and an empty session", async () => {
    const id = await newInstance("打卡");
    const { body } = await call<{
      instance: { id: string };
      page: { blocks: unknown[] };
      tables: unknown[];
      session: { id: string; records: unknown[] };
    }>(`/api/instances/${id}`);

    // The detail response used to serialise the Instance class, which has no id
    // field, so the client requested /api/instances/undefined/...
    expect(body.instance.id).toBe(id);
    expect(body.page.blocks).toEqual([]);
    expect(body.tables).toEqual([]);
    expect(body.session.records).toEqual([]);
  });

  it("answers through the script planner and records the turn", async () => {
    const id = await newInstance("闲聊");
    const run = await call<{ status: string; output: string }>(`/api/instances/${id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "你好" })
    });

    expect(run.body.status).toBe("completed");
    expect(run.body.output).toContain("你好");

    const session = await call<{ session: { records: { type: string }[] } }>(
      `/api/instances/${id}/session`
    );
    const types = session.body.session.records.map((record) => record.type);
    expect(types).toContain("turn/user");
    expect(types).toContain("assistant/message");
    expect(types).toContain("turn/end");
  });

  it("updates, soft-deletes and filters rows", async () => {
    const id = await newInstance("数据");
    seedPage(id, "俯卧撑");

    const inserted = await call<{ row: { id: number; reps: number } }>(
      `/api/instances/${id}/data/pushups`,
      { method: "POST", body: JSON.stringify({ reps: 10, note: "第一组" }) }
    );
    expect(inserted.status).toBe(201);

    const updated = await call<{ row: { reps: number; note: string } }>(
      `/api/instances/${id}/data/pushups/${inserted.body.row.id}`,
      { method: "PUT", body: JSON.stringify({ reps: 12 }) }
    );
    expect(updated.body.row).toMatchObject({ reps: 12, note: "第一组" });

    const removed = await call<{ archived: boolean }>(
      `/api/instances/${id}/data/pushups/${inserted.body.row.id}`,
      { method: "DELETE" }
    );
    expect(removed.body.archived).toBe(true);

    const list = await call<{ total: number }>(`/api/instances/${id}/data/pushups`);
    expect(list.body.total).toBe(0);

    const withArchived = await call<{ total: number }>(
      `/api/instances/${id}/data/pushups?includeArchived=true`
    );
    expect(withArchived.body.total).toBe(1);
  });

  it("restores a page snapshot through the API", async () => {
    const id = await newInstance("历史");
    seedPage(id, "第一版");
    seedPage(id, "第二版");

    const history = await call<{ history: { at: string; reason: string; title: string }[] }>(
      `/api/instances/${id}/history`
    );
    expect(history.body.history.length).toBeGreaterThanOrEqual(2);

    const target = history.body.history.find((entry) => entry.title === "第一版");
    expect(target).toBeDefined();

    const restored = await call<{ page: { title: string } }>(
      `/api/instances/${id}/history/restore`,
      { method: "POST", body: JSON.stringify({ at: target?.at }) }
    );
    expect(restored.body.page.title).toBe("第一版");

    const after = await call<{ history: { reason: string }[] }>(`/api/instances/${id}/history`);
    expect(after.body.history[0]?.reason).toMatch(/^restore /);
  });

  it("exports and re-imports an instance", async () => {
    const id = await newInstance("导出");
    seedPage(id, "可导出");
    await call(`/api/instances/${id}/data/pushups`, {
      method: "POST",
      body: JSON.stringify({ reps: 7, note: "x" })
    });

    const exported = await call<{ format: string }>(`/api/instances/${id}/export`);
    expect(exported.body.format).toBe("softlet.instance.v1");

    const imported = await call<{ instance: { id: string } }>("/api/instances/import", {
      method: "POST",
      body: JSON.stringify({ bundle: exported.body, name: "导入的" })
    });
    expect(imported.status).toBe(201);

    const detail = await call<{ page: { title: string }; tables: { rows: number }[] }>(
      `/api/instances/${imported.body.instance.id}`
    );
    expect(detail.body.page.title).toBe("可导出");
    expect(detail.body.tables[0]?.rows).toBe(1);
  });

  it("refuses a second concurrent run on the same instance", async () => {
    const id = await newInstance("锁");
    const lock = join(home, "instances", id, "state", "run.lock");
    expect(existsSync(lock)).toBe(false);
    writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));

    const busy = await call<{ error: string }>(`/api/instances/${id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "并发" })
    });
    expect(busy.status).toBe(409);
  });

  it("refuses data for a table the page does not use", async () => {
    const id = await newInstance("空页面");
    const response = await call(`/api/instances/${id}/data/pushups`, {
      method: "POST",
      body: JSON.stringify({ reps: 10 })
    });
    expect(response.status).toBe(404);
  });
});
