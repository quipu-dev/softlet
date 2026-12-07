import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Planner } from "@softlet/kernel";
import { createScriptPlanner, currentRunSignal } from "@softlet/planner";
import { applyPatch } from "@softlet/schema";
import { openInstance } from "@softlet/store";
import { createHostServer } from "./server.js";
import type { ModelConfigView, ModelRuntime } from "./model-service.js";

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

  it("updates the model profile and swaps the planner", async () => {
    const info = { kind: "ai" as const, model: "old-model", source: "environment" };
    const saved: unknown[] = [];
    const modelConfig = (): ModelConfigView => ({
      profile: {
        provider: "deepseek" as const,
        baseURL: "https://api.deepseek.com",
        model: info.model,
        reasoning: "auto" as const
      },
      key: { configured: true, source: "environment" },
      profileSource: "environment" as const,
      settingsFile: join(home, "settings.json"),
      availableModels: ["old-model"]
    });
    const models: ModelRuntime = {
      get planner() {
        return createScriptPlanner();
      },
      get info() {
        return info;
      },
      config: modelConfig,
      async save(profile) {
        saved.push(profile);
        info.model = String((profile as { model?: unknown }).model ?? "");
        return modelConfig();
      },
      async test() {
        return { ok: true, model: "new-model", models: ["new-model"], latencyMs: 5 };
      }
    };

    const modelHome = mkdtempSync(join(tmpdir(), "softlet-model-"));
    const modelServer = createHostServer({
      home: modelHome,
      planner: createScriptPlanner(),
      plannerInfo: { kind: "script" },
      models,
      webRoot: join(modelHome, "no-ui")
    });
    await new Promise<void>((resolve) => modelServer.listen(0, "127.0.0.1", resolve));
    const modelBase = `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}`;

    const settings = await (await fetch(`${modelBase}/api/settings`)).json() as {
      planner: { model?: string };
      model: { profile: { model: string } };
    };
    expect(settings.model.profile.model).toBe("old-model");

    const savedResponse = await fetch(`${modelBase}/api/settings/model`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        profile: {
          provider: "deepseek",
          baseURL: "https://api.deepseek.com",
          model: "new-model",
          reasoning: "on"
        }
      })
    });
    expect(savedResponse.status).toBe(200);
    expect(saved).toHaveLength(1);

    const after = await (await fetch(`${modelBase}/api/settings`)).json() as {
      planner: { model?: string };
    };
    expect(after.planner.model).toBe("new-model");

    const tested = await (await fetch(`${modelBase}/api/settings/model/test`, { method: "POST" })).json() as {
      ok: boolean;
      models: string[];
    };
    expect(tested).toMatchObject({ ok: true, models: ["new-model"] });

    modelServer.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      modelServer.close((error) => (error ? reject(error) : resolve()))
    );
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

  it("moves the page cursor between versions", async () => {
    const id = await newInstance("历史");
    seedPage(id, "第一版");
    seedPage(id, "第二版");

    const detail = await call<{
      versions: { cursor: number; entries: { seq: number; title: string }[] };
    }>(`/api/instances/${id}`);

    expect(detail.body.versions.cursor).toBe(detail.body.versions.entries.length - 1);
    const first = detail.body.versions.entries.find((entry) => entry.title === "第一版");
    expect(first).toBeDefined();

    const checkedOut = await call<{ page: { title: string }; versions: { cursor: number } }>(
      `/api/instances/${id}/history/checkout`,
      { method: "POST", body: JSON.stringify({ seq: first?.seq }) }
    );

    expect(checkedOut.body.page.title).toBe("第一版");
    expect(checkedOut.body.versions.cursor).toBe(first?.seq);

    // A new growth after a checkout discards the redo tail.
    seedPage(id, "第三版");
    const after = await call<{ versions: { entries: { title: string }[] } }>(
      `/api/instances/${id}`
    );
    expect(after.body.versions.entries.map((entry) => entry.title).at(-1)).toBe("第三版");
  });

  it("moves a deleted instance to trash and restores it", async () => {
    const id = await newInstance("回收站");
    await call(`/api/instances/${id}`, { method: "DELETE" });

    const trash = await call<{ entries: { name: string; meta: { id: string } }[] }>("/api/trash/entries");
    const entry = trash.body.entries.find((item) => item.meta.id === id);
    expect(entry).toBeDefined();

    await call(`/api/trash/${entry?.name}/restore`, { method: "POST" });
    const list = await call<{ instances: { id: string }[] }>("/api/instances");
    expect(list.body.instances.map((item) => item.id)).toContain(id);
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

  it("restores a soft-deleted row", async () => {
    const id = await newInstance("行回收站");
    seedPage(id, "俯卧撑");
    const inserted = await call<{ row: { id: number } }>(`/api/instances/${id}/data/pushups`, {
      method: "POST",
      body: JSON.stringify({ reps: 5 })
    });

    await call(`/api/instances/${id}/data/pushups/${inserted.body.row.id}`, { method: "DELETE" });
    await call(`/api/instances/${id}/data/pushups/${inserted.body.row.id}/restore`, { method: "POST" });

    const list = await call<{ total: number; archived: number }>(`/api/instances/${id}/data/pushups`);
    expect(list.body.total).toBe(1);
    expect(list.body.archived).toBe(0);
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

  it("keeps running past the old eight-step cap", async () => {
    let calls = 0;
    const manySteps: Planner = {
      plan: async () => {
        calls += 1;
        if (calls <= 12) {
          return {
            id: `step-${calls}`,
            type: "tool_call",
            toolName: "read_page",
            arguments: {},
            createdAt: "2026-12-07T00:00:00.000Z"
          };
        }
        return {
          id: "final",
          type: "final_answer",
          content: "读完了。",
          createdAt: "2026-12-07T00:00:01.000Z"
        };
      }
    };

    const stepHome = mkdtempSync(join(tmpdir(), "softlet-steps-"));
    const stepServer = createHostServer({
      home: stepHome,
      planner: manySteps,
      plannerInfo: { kind: "script" },
      webRoot: join(stepHome, "no-ui")
    });
    await new Promise<void>((resolve) => stepServer.listen(0, "127.0.0.1", resolve));
    const stepBase = `http://127.0.0.1:${(stepServer.address() as AddressInfo).port}`;

    const created = await fetch(`${stepBase}/api/instances`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "长回合" })
    });
    const { instance } = (await created.json()) as { instance: { id: string } };

    const response = await fetch(`${stepBase}/api/instances/${instance.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "多读几次" })
    });
    const body = (await response.json()) as { status: string; steps: number; error?: string };

    expect(body.status).toBe("completed");
    expect(body.error).toBeUndefined();
    expect(calls).toBe(13);

    await new Promise<void>((resolve, reject) =>
      stepServer.close((error) => (error ? reject(error) : resolve()))
    );
  });

  it("streams text, thinking and tool lifecycle over SSE", async () => {
    let call = 0;
    const streaming: Planner = {
      plan: async (_context, onChunk) => {
        call += 1;
        onChunk?.({ type: "text", content: call === 1 ? "我先看看页面。" : "已经加好了。", index: 0 });
        if (call === 1) {
          return {
            id: "stream-1",
            type: "tool_call",
            toolName: "read_page",
            arguments: {},
            createdAt: "2026-12-07T00:00:00.000Z"
          };
        }
        onChunk?.({ type: "thinking", content: "检查一下有没有遗漏。", index: 1 });
        return {
          id: "stream-2",
          type: "final_answer",
          content: "已经加好了。",
          createdAt: "2026-12-07T00:00:01.000Z"
        };
      }
    };

    const streamHome = mkdtempSync(join(tmpdir(), "softlet-stream-"));
    const streamServer = createHostServer({
      home: streamHome,
      planner: streaming,
      plannerInfo: { kind: "script" },
      webRoot: join(streamHome, "no-ui")
    });
    await new Promise<void>((resolve) => streamServer.listen(0, "127.0.0.1", resolve));
    const streamBase = `http://127.0.0.1:${(streamServer.address() as AddressInfo).port}`;

    const created = await fetch(`${streamBase}/api/instances`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "流式" })
    });
    const { instance } = (await created.json()) as { instance: { id: string } };

    const response = await fetch(`${streamBase}/api/instances/${instance.id}/messages/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "加个表单" })
    });

    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const raw = await response.text();
    const frames = raw
      .split("\n\n")
      .filter((chunk) => chunk.startsWith("data: "))
      .map((chunk) => JSON.parse(chunk.slice("data: ".length)) as Record<string, unknown>);

    expect(frames.at(-1)?.type).toBe("done");
    const records = frames
      .filter((frame) => frame.type === "record")
      .map((frame) => frame.record as {
        type: string;
        seq: number;
        data: Record<string, unknown>;
      });
    const types = records.map((record) => record.type);
    expect(types.slice(0, 2)).toEqual(["turn/user", "turn/start"]);
    expect(types).toContain("assistant/partial");
    expect(types).toContain("tool/call");
    expect(types).toContain("tool/result");
    expect(types).toContain("assistant/message");
    expect(types).toContain("turn/end");

    const streamedText = records
      .filter((record) => record.type === "assistant/partial")
      .map((record) => String(record.data.text ?? ""))
      .join("");
    const streamedThinking = records
      .filter((record) => record.type === "assistant/partial")
      .map((record) => String(record.data.thinking ?? ""))
      .join("");
    expect(streamedText).toContain("我先看看页面。");
    expect(streamedThinking).toContain("检查一下有没有遗漏。");

    const toolCall = records.find((record) => record.type === "tool/call");
    expect(toolCall?.data.actionId).toEqual(expect.any(String));
    expect(toolCall?.data.toolName).toBe("read_page");
    expect(toolCall?.data.arguments).toEqual({});
    expect(toolCall?.data.step).toEqual(expect.any(Number));
    expect(typeof toolCall?.data.startedAt).toBe("string");

    const result = records.find((record) => record.type === "tool/result");
    expect(result?.data.actionId).toBe(toolCall?.data.actionId);
    expect(result?.data.success).toBe(true);
    expect(result?.data.result).toMatchObject({ version: expect.any(Number) });
    expect(result?.data.meta).toMatchObject({ kind: "page" });
    expect(typeof result?.data.latencyMs).toBe("number");

    const callIndex = records.findIndex((record) => record.type === "tool/call");
    const resultIndex = records.findIndex((record) => record.type === "tool/result");
    expect(callIndex).toBeGreaterThan(-1);
    expect(resultIndex).toBeGreaterThan(callIndex);

    const message = records.find((record) => record.type === "assistant/message");
    expect(message?.data.text).toBe("已经加好了。");
    expect(message?.data.step).toEqual(expect.any(Number));

    const done = frames.at(-1)?.summary as { status?: string } | undefined;
    expect(done?.status).toBe("completed");

    await new Promise<void>((resolve, reject) =>
      streamServer.close((error) => (error ? reject(error) : resolve()))
    );
  });

  it("purges one trash entry for good", async () => {
    const id = await newInstance("彻底删");
    await call(`/api/instances/${id}`, { method: "DELETE" });

    const trash = await call<{ entries: { name: string; meta: { id: string } }[] }>("/api/trash/entries");
    const entry = trash.body.entries.find((item) => item.meta.id === id);
    if (entry === undefined) throw new Error("trash entry missing");

    const purged = await call<{ purged: boolean }>(`/api/trash/${entry.name}`, { method: "DELETE" });
    expect(purged.status).toBe(200);
    expect(purged.body.purged).toBe(true);

    const after = await call<{ entries: { name: string }[] }>("/api/trash/entries");
    expect(after.body.entries.map((item) => item.name)).not.toContain(entry.name);
    expect(existsSync(join(home, ".trash", entry.name))).toBe(false);

    const missing = await call<{ error: string }>(`/api/trash/${entry.name}`, { method: "DELETE" });
    expect(missing.status).toBe(404);
  });

  it("keeps a streaming turn alive when the client disconnects", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let attempts = 0;
    const slow: Planner = {
      plan: async (_context, onChunk) => {
        attempts += 1;
        onChunk?.({ type: "text", content: "半截回复。", index: 0 });
        if (attempts === 1) await gate;
        return {
          id: "slow-final",
          type: "final_answer",
          content: "半截回复。收尾。",
          createdAt: "2026-12-07T00:00:01.000Z"
        };
      }
    };

    const slowHome = mkdtempSync(join(tmpdir(), "softlet-continue-"));
    const slowServer = createHostServer({
      home: slowHome,
      planner: slow,
      plannerInfo: { kind: "script" },
      webRoot: join(slowHome, "no-ui")
    });
    await new Promise<void>((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
    const slowBase = `http://127.0.0.1:${(slowServer.address() as AddressInfo).port}`;

    const created = await fetch(`${slowBase}/api/instances`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "断线继续" })
    });
    const { instance } = (await created.json()) as { instance: { id: string } };

    const controller = new AbortController();
    const response = await fetch(`${slowBase}/api/instances/${instance.id}/messages/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "慢慢说" }),
      signal: controller.signal
    });
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error("stream has no body");

    const decoder = new TextDecoder();
    let seen = "";
    while (!seen.includes("半截回复。")) {
      const read = await reader.read();
      if (read.done) break;
      seen += decoder.decode(read.value, { stream: true });
    }
    expect(seen).toContain("半截回复。");

    // What a page refresh does: drop the socket, keep the run.
    controller.abort();
    await reader.cancel().catch(() => undefined);

    const detail = async () =>
      (await fetch(`${slowBase}/api/instances/${instance.id}`)).json() as Promise<{
        running: boolean;
        session: { records: { type: string; data: Record<string, unknown> }[] };
      }>;

    let during: Awaited<ReturnType<typeof detail>> | undefined;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const next = await detail();
      if (
        next.running &&
        next.session.records.some(
          (record) => record.type === "assistant/partial" && record.data.text === "半截回复。"
        )
      ) {
        during = next;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (during === undefined) throw new Error("no draft survived the disconnect");
    expect(during.session.records.some((record) => record.type === "turn/user")).toBe(true);

    release();

    let after: Awaited<ReturnType<typeof detail>> | undefined;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const next = await detail();
      if (!next.running) {
        after = next;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (after === undefined) throw new Error("the run never finished");
    const types = after.session.records.map((record) => record.type);
    expect(types).toContain("assistant/message");
    expect(types).toContain("turn/end");
    const final = after.session.records.find((record) => record.type === "assistant/message");
    expect(String(final?.data.text)).toContain("收尾");

    slowServer.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      slowServer.close((error) => (error ? reject(error) : resolve()))
    );
  });

  it("stops a run through the explicit endpoint", async () => {
    const stoppable: Planner = {
      plan: async (_context, onChunk) => {
        onChunk?.({ type: "text", content: "停之前。", index: 0 });
        const signal = currentRunSignal();
        await new Promise<void>((resolve) => {
          if (signal?.aborted === true) {
            resolve();
            return;
          }
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        throw new Error("aborted by stop");
      }
    };

    const stopHome = mkdtempSync(join(tmpdir(), "softlet-stop-"));
    const stopServer = createHostServer({
      home: stopHome,
      planner: stoppable,
      plannerInfo: { kind: "script" },
      webRoot: join(stopHome, "no-ui")
    });
    await new Promise<void>((resolve) => stopServer.listen(0, "127.0.0.1", resolve));
    const stopBase = `http://127.0.0.1:${(stopServer.address() as AddressInfo).port}`;

    const created = await fetch(`${stopBase}/api/instances`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "可停止" })
    });
    const { instance } = (await created.json()) as { instance: { id: string } };

    const response = await fetch(`${stopBase}/api/instances/${instance.id}/messages/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "开始后停下" })
    });
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error("stream has no body");
    const decoder = new TextDecoder();
    let seen = "";
    while (!seen.includes("停之前。")) {
      const read = await reader.read();
      if (read.done) break;
      seen += decoder.decode(read.value, { stream: true });
    }
    expect(seen).toContain("停之前。");
    const stopped = await fetch(`${stopBase}/api/instances/${instance.id}/messages/stop`, {
      method: "POST",
      headers: { "content-type": "application/json" }
    });
    expect(stopped.status).toBe(200);
    expect(((await stopped.json()) as { stopped: boolean }).stopped).toBe(true);
    await reader.cancel().catch(() => undefined);

    let detail: { running: boolean; session: { records: { type: string; data: Record<string, unknown> }[] } } | undefined;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      detail = (await (await fetch(`${stopBase}/api/instances/${instance.id}`)).json()) as typeof detail;
      if (detail?.running === false) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (detail === undefined || detail.running) throw new Error("the run did not stop");

    const records = detail.session.records;
    expect(
      records.some((record) => record.type === "assistant/partial" && record.data.text === "停之前。")
    ).toBe(true);
    expect(records.some((record) => record.type === "assistant/message")).toBe(false);
    const end = records.find((record) => record.type === "turn/end");
    expect(end?.data.status).toBe("stopped");

    stopServer.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      stopServer.close((error) => (error ? reject(error) : resolve()))
    );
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
