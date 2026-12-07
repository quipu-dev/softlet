// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.js";
import type { ModelConfig, ModelProfile, SessionRecord } from "./types.js";

const instance = {
  id: "demo",
  name: "俯卧撑",
  createdAt: "2026-12-07T00:00:00.000Z",
  updatedAt: "2026-12-07T01:00:00.000Z",
  lastActivityAt: "2026-12-07T01:00:00.000Z",
  schemaVersion: 1,
  formatVersion: 1,
  title: "俯卧撑打卡",
  blocks: 1,
  tables: 1,
  rows: 1,
  records: 0
};

let records: SessionRecord[] = [];
let running = false;
let modelSaves: ModelProfile[] = [];
let modelConfig: ModelConfig = {
  profile: {
    provider: "deepseek",
    baseURL: "https://api.deepseek.com",
    model: "deepseek-v4-flash",
    reasoning: "auto"
  },
  key: { configured: true, source: "credentials file" },
  profileSource: "settings file",
  settingsFile: "/tmp/softlet/settings.json",
  availableModels: ["deepseek-v4-flash", "deepseek-v4-pro"]
};

let sent: unknown[] = [];
let updates: unknown[] = [];
let checkedOut: number[] = [];

const page = {
  version: 1,
  title: "俯卧撑打卡",
  blocks: [
    {
      type: "form" as const,
      title: "记一组",
      table: "pushups",
      submitLabel: "保存",
      fields: [{ name: "reps", label: "组数", kind: "number" as const }]
    },
    {
      type: "table" as const,
      title: "最近记录",
      table: "pushups",
      pageSize: 20,
      columns: [{ name: "reps", label: "组数" }]
    }
  ]
};

function detail() {
  return {
    instance,
    page,
    tables: [{ table: "pushups", columns: [{ name: "reps", kind: "number" }], rows: 1 }],
    versions: {
      nextSeq: 3,
      cursor: 1,
      entries: [
        { seq: 0, at: "0-2026-12-07T00-00-00-000Z", reason: "create", title: "空页面", blocks: 0, tables: {} },
        { seq: 1, at: "1-2026-12-07T00-00-00-000Z", reason: "apply_page_patch", title: "旧页面", blocks: 0, tables: {} }
      ]
    },
    running,
    session: { id: "s1", createdAt: 1, records }
  };
}

function respond(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status < 400,
    status,
    text: () => Promise.resolve(JSON.stringify(body))
  } as unknown as Response);
}

beforeEach(() => {
  records = [];
  running = false;
  localStorage.clear();
  sent = [];
  updates = [];
  modelSaves = [];
  window.location.hash = "#/";
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined
  }));
  Element.prototype.scrollIntoView = () => undefined;

  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url === "/api/instances" && method === "GET") return respond({ instances: [instance] });
      if (url === "/api/settings") {
        return respond({
          home: "/tmp/instances",
          planner: { kind: "ai", model: modelConfig.profile.model },
          model: modelConfig,
          versions: { app: "0.2.0" },
          instances: ["demo"]
        });
      }
      if (url === "/api/trash/entries") return respond({ entries: [] });
      if (url === "/api/settings/model" && method === "PUT") {
        const body = JSON.parse(String(init?.body)) as { profile: ModelProfile };
        modelSaves.push(body.profile);
        modelConfig = { ...modelConfig, profile: body.profile, profileSource: "settings file" };
        return respond({ model: modelConfig });
      }
      if (url === "/api/settings/model/test" && method === "POST") {
        return respond({ ok: true, model: modelConfig.profile.model, models: modelConfig.availableModels, latencyMs: 3 });
      }
      if (url === "/api/instances/demo" && method === "GET") return respond(detail());
      if (url.startsWith("/api/instances/demo/session") && method === "GET") {
        const after = Number(new URL(url, "http://x").searchParams.get("after") ?? 0);
        return respond({
          session: {
            id: "s1",
            createdAt: 1,
            records: records.filter((record) => record.seq > after)
          },
          running
        });
      }
      if (url.startsWith("/api/instances/demo/data/pushups") && method === "GET") {
        return respond({
          items: [{ id: 1, reps: 100, created_at: "2026-12-07T08:00:00.000Z" }],
          total: 1,
          archived: 0
        });
      }
      if (url === "/api/instances/demo/data/pushups/1" && method === "PUT") {
        updates.push(JSON.parse(String(init?.body)));
        return respond({ row: { id: 1, reps: 120 } });
      }
      if (url === "/api/instances/demo/messages/stream" && method === "POST") {
        sent.push(JSON.parse(String(init?.body)));
        const base = records.length;
        const callId = "call-1";
        records = [
          ...records,
          { type: "turn/user", seq: base + 1, time: 3, data: { text: "再来一列", runId: "run-1" } },
          { type: "turn/start", seq: base + 2, time: 3, data: { runId: "run-1" } },
          {
            type: "assistant/partial",
            seq: base + 3,
            time: 4,
            data: { text: "好的，", thinking: "先看页面", runId: "run-1", step: 0 }
          },
          {
            type: "tool/call",
            seq: base + 4,
            time: 4,
            data: {
              runId: "run-1",
              step: 0,
              actionId: callId,
              toolName: "read_page",
              arguments: {},
              startedAt: "2026-12-07T00:00:00.000Z"
            }
          },
          {
            type: "tool/result",
            seq: base + 5,
            time: 4,
            data: {
              runId: "run-1",
              step: 0,
              actionId: callId,
              toolName: "read_page",
              success: true,
              result: { version: 1, title: "俯卧撑打卡", blocks: [] },
              meta: { kind: "page", title: "俯卧撑打卡", blocks: 0 },
              latencyMs: 12,
              startedAt: "2026-12-07T00:00:00.000Z",
              completedAt: "2026-12-07T00:00:00.012Z"
            }
          },
          {
            type: "assistant/partial",
            seq: base + 6,
            time: 5,
            data: { text: "已经加上了。", thinking: "", runId: "run-1", step: 1 }
          },
          {
            type: "assistant/message",
            seq: base + 7,
            time: 5,
            data: { text: "好的，已经加上了。", runId: "run-1", step: 1 }
          },
          { type: "turn/end", seq: base + 8, time: 6, data: { runId: "run-1", status: "completed" } }
        ];
        const frames = [
          ...records.slice(base).map((record) => ({ v: 1, type: "record", record })),
          {
            v: 1,
            type: "done",
            summary: { runId: "run-1", status: "completed", steps: 2, output: "好的，已经加上了。" }
          }
        ];
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            for (const frame of frames) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
            }
            controller.close();
          }
        });
        return Promise.resolve({
          ok: true,
          status: 200,
          body: stream,
          text: () => Promise.resolve("")
        } as unknown as Response);
      }

      if (url === "/api/instances/demo/messages" && method === "POST") {
        sent.push(JSON.parse(String(init?.body)));
        records = [
          ...records,
          { type: "turn/user", seq: records.length + 1, time: 3, data: { text: "再来一列" } },
          { type: "assistant/message", seq: records.length + 2, time: 4, data: { text: "好的，已经加上了。" } }
        ];
        return respond({ runId: "run-1", status: "completed", steps: 1, output: "好的，已经加上了。", events: [] });
      }
      if (url === "/api/instances/demo/history/checkout") {
        checkedOut.push((JSON.parse(String(init?.body)) as { seq: number }).seq);
        return respond({ page, versions: detail().versions });
      }

      return respond({ error: `unhandled ${method} ${url}` }, 404);
    })
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Softlet shell", () => {
  it("shows the home grid and opens a software", async () => {
    render(<App />);
    await screen.findByText("Softlet");
    await screen.findByText("俯卧撑打卡");
    fireEvent.click(screen.getByText("俯卧撑打卡"));
    await waitFor(() => expect(window.location.hash).toBe("#/s/demo"));
  });

  it("draws the page and sends a message from the floating chat", async () => {
    window.location.hash = "#/s/demo";
    render(<App />);

    await screen.findByText("最近记录");
    fireEvent.click(screen.getByLabelText("对话"));
    const textarea = await screen.findByPlaceholderText("说说你想让它长成什么样");
    fireEvent.change(textarea, { target: { value: "再来一列" } });
    fireEvent.click(screen.getByText("发送"));

    await waitFor(() => expect(sent).toEqual([{ text: "再来一列" }]));
    // The stream bubble and the persisted record can both exist for a moment.
    expect((await screen.findAllByText(/好的，已经加上了。/)).length).toBeGreaterThan(0);
  });

  it("keeps the software name and history controls inside the ball panel", async () => {
    window.location.hash = "#/s/demo";
    render(<App />);

    await screen.findByText("最近记录");
    fireEvent.click(screen.getByLabelText("对话"));
    fireEvent.click(await screen.findByText("快捷"));

    const panel = screen.getByRole("dialog", { name: "对话与快捷入口" });
    expect(within(panel).getByText("当前软件")).toBeDefined();
    // The name appears as the current software and again in the switcher list.
    expect(within(panel).getAllByText("俯卧撑打卡").length).toBeGreaterThan(0);

    fireEvent.click(within(panel).getByText("历史"));
    await screen.findByText("页面历史");
  });

  it("steps back to the previous page version from the quick pane", async () => {
    window.location.hash = "#/s/demo";
    render(<App />);

    await screen.findByText("最近记录");
    fireEvent.click(screen.getByLabelText("对话"));
    fireEvent.click(await screen.findByText("快捷"));

    const panel = screen.getByRole("dialog", { name: "对话与快捷入口" });
    fireEvent.click(within(panel).getByText("撤销"));
    await waitFor(() => expect(checkedOut).toEqual([0]));
  });

  it("shows the half reply saved before a refresh", async () => {
    running = false;
    records = [
      { type: "turn/user", seq: 1, time: 1, data: { text: "写一段", runId: "run-9" } },
      { type: "assistant/partial", seq: 2, time: 2, data: { text: "半截回复。", thinking: "", runId: "run-9", step: 0 } },
      { type: "turn/end", seq: 3, time: 3, data: { status: "stopped", runId: "run-9" } }
    ];
    window.location.hash = "#/s/demo";
    render(<App />);

    await screen.findByText("最近记录");
    fireEvent.click(screen.getByLabelText("对话"));
    expect(await screen.findByText("半截回复。")).toBeDefined();
  });

  it("polls a run that is still alive and then shows the final message", async () => {
    running = true;
    records = [
      { type: "turn/user", seq: 1, time: 1, data: { text: "慢慢说", runId: "run-9" } },
      { type: "assistant/partial", seq: 2, time: 2, data: { text: "半截", thinking: "", runId: "run-9", step: 0 } },
      { type: "assistant/partial", seq: 3, time: 3, data: { text: "回复。", thinking: "", runId: "run-9", step: 0 } }
    ];
    window.location.hash = "#/s/demo";
    render(<App />);

    await screen.findByText("最近记录");
    fireEvent.click(screen.getByLabelText("对话"));
    await screen.findByText("半截回复。");

    running = false;
    records = [
      ...records,
      { type: "assistant/message", seq: 4, time: 4, data: { text: "半截回复。收尾。", runId: "run-9", step: 0 } },
      { type: "turn/end", seq: 5, time: 5, data: { status: "completed", runId: "run-9" } }
    ];
    await waitFor(() => expect(screen.getByText("半截回复。收尾。")).toBeDefined(), { timeout: 3000 });
  });

  it("opens the quick pane with ⌘K and settings with ⌘,", async () => {
    window.location.hash = "#/s/demo";
    render(<App />);

    await screen.findByText("最近记录");
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const panel = await screen.findByRole("dialog", { name: "对话与快捷入口" });
    expect(within(panel).getByText("当前软件")).toBeDefined();

    fireEvent.keyDown(window, { key: ",", metaKey: true });
    await waitFor(() => expect(window.location.hash).toBe("#/settings"));
  });

  it("focuses the home search with ⌘K", async () => {
    render(<App />);
    const search = await screen.findByPlaceholderText("搜索软件");
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(document.activeElement).toBe(search);
  });

  it("renders the execution transcript when details are on", async () => {
    localStorage.setItem("softlet.detail", "1");
    records = [
      { type: "turn/user", seq: 1, time: 1, data: { text: "加个表单", runId: "run-1" } },
      { type: "turn/start", seq: 2, time: 1, data: { runId: "run-1" } },
      {
        type: "assistant/partial",
        seq: 3,
        time: 2,
        data: { thinking: "先看看页面。", text: "我来看一下。", runId: "run-1", step: 0 }
      },
      {
        type: "tool/call",
        seq: 4,
        time: 3,
        data: {
          runId: "run-1",
          step: 0,
          actionId: "call-1",
          toolName: "read_page",
          arguments: {},
          startedAt: "2026-12-07T00:00:00.000Z"
        }
      },
      {
        type: "tool/result",
        seq: 5,
        time: 3,
        data: {
          runId: "run-1",
          step: 0,
          actionId: "call-1",
          toolName: "read_page",
          success: true,
          result: { version: 1, title: "俯卧撑打卡", blocks: [] },
          meta: { kind: "page", title: "俯卧撑打卡", blocks: 0 },
          latencyMs: 35,
          startedAt: "2026-12-07T00:00:00.000Z",
          completedAt: "2026-12-07T00:00:00.035Z"
        }
      },
      {
        type: "assistant/partial",
        seq: 6,
        time: 4,
        data: { thinking: "", text: "已经加好了。", runId: "run-1", step: 1 }
      },
      {
        type: "assistant/message",
        seq: 7,
        time: 4,
        data: { text: "已经加好了。", runId: "run-1", step: 1 }
      },
      { type: "turn/end", seq: 8, time: 5, data: { runId: "run-1", status: "completed" } }
    ];
    window.location.hash = "#/s/demo";
    render(<App />);

    await screen.findByText("最近记录");
    fireEvent.click(screen.getByLabelText("对话"));
    const header = await screen.findByText("已完成", { exact: false });
    expect(screen.queryByText("思考")).toBeNull();
    fireEvent.click(header.closest("button")!);
    expect(await screen.findByText("思考")).toBeDefined();
    expect(screen.getByText("读取页面")).toBeDefined();
    expect(screen.getByText("当前页面")).toBeDefined();
    expect(screen.getByText("我来看一下。")).toBeDefined();

    fireEvent.click(screen.getByText("读取页面").closest("button")!);
    expect(await screen.findByText("输入")).toBeDefined();
    expect(screen.getByText("结果")).toBeDefined();
    expect(screen.getByText("变更")).toBeDefined();
  });

  it("edits the model profile from settings", async () => {
    window.location.hash = "#/settings";
    render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: "模型" }));
    const model = await screen.findByLabelText("模型名称");
    fireEvent.change(model, { target: { value: "deepseek-v4-pro" } });
    fireEvent.change(screen.getByLabelText("思考模式"), { target: { value: "on" } });
    fireEvent.change(screen.getByLabelText("Temperature"), { target: { value: "0.4" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(modelSaves).toHaveLength(1));
    expect(modelSaves[0]).toMatchObject({
      model: "deepseek-v4-pro",
      reasoning: "on",
      temperature: 0.4
    });
    expect(await screen.findByText(/已保存/)).toBeDefined();
  });

  it("edits a row from the table block", async () => {
    window.location.hash = "#/s/demo";
    render(<App />);

    await screen.findByText("最近记录");
    await screen.findByText("100");
    const tableSection = screen.getByText("最近记录").closest("section");
    if (tableSection === null) throw new Error("table block missing");

    fireEvent.click(within(tableSection).getByText("改"));
    const input = within(tableSection).getAllByRole("spinbutton")[0] as HTMLInputElement;
    fireEvent.change(input, { target: { value: "120" } });
    fireEvent.click(within(tableSection).getByText("保存"));

    await waitFor(() => expect(updates).toEqual([{ reps: 120 }]));
  });
});
