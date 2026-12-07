// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.js";
import type { SessionRecord } from "./types.js";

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
let withApproval = false;
let seeded = false;
let sent: unknown[] = [];
let updates: unknown[] = [];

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

function detail(approval = false) {
  if (approval && !seeded) {
    seeded = true;
    records = [
      { type: "turn/user", seq: 1, time: 1, data: { text: "加个表单", runId: "run-1" } },
      {
        type: "approval/requested",
        seq: 2,
        time: 2,
        data: {
          runId: "run-1",
          approvalId: "approval-1",
          toolName: "apply_page_patch",
          risk: "write",
          arguments: { blocks: [{ type: "form" }, { type: "table" }] }
        }
      }
    ];
  }

  return {
    instance,
    page,
    tables: [{ table: "pushups", columns: [{ name: "reps", kind: "number" }], rows: 1 }],
    history: [
      { at: "2026-12-07T00-00-00-000Z", reason: "apply_page_patch", title: "旧页面", blocks: 0, tables: {} }
    ],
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
  withApproval = false;
  seeded = false;
  sent = [];
  updates = [];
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
        return respond({ home: "/tmp/instances", planner: { kind: "script" }, versions: { app: "0.2.0" }, instances: ["demo"] });
      }
      if (url === "/api/instances/demo" && method === "GET") return respond(detail(withApproval));
      if (url.startsWith("/api/instances/demo/data/pushups") && method === "GET") {
        return respond({ items: [{ id: 1, reps: 100, created_at: "2026-12-07T08:00:00.000Z" }], total: 1 });
      }
      if (url === "/api/instances/demo/data/pushups/1" && method === "PUT") {
        updates.push(JSON.parse(String(init?.body)));
        return respond({ row: { id: 1, reps: 120 } });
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
      if (url === "/api/instances/demo/approvals" && method === "POST") {
        records = [...records, { type: "approval/resolved", seq: 9, time: 5, data: { approvalId: "approval-1", decision: "approved" } }];
        return respond({ runId: "run-1", status: "completed", steps: 1, output: "好了", events: [] });
      }
      if (url === "/api/instances/demo/history/restore") {
        return respond({ page, history: detail().history });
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
    await screen.findByText("好的，已经加上了。");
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

  it("asks for approval and resolves it", async () => {
    withApproval = true;
    window.location.hash = "#/s/demo";
    render(<App />);

    await screen.findByText("最近记录");
    fireEvent.click(screen.getByLabelText("对话"));
    await screen.findByText(/待确认：修改页面/);
    fireEvent.click(screen.getByText("允许"));
    await waitFor(() => expect(screen.queryByText(/待确认：修改页面/)).toBeNull());
  });

  it("edits a row from the table block", async () => {
    window.location.hash = "#/s/demo";
    render(<App />);

    await screen.findByText("最近记录");
    await screen.findByText("100");
    fireEvent.click(screen.getByText("改"));
    const input = screen.getAllByRole("textbox")[0] as HTMLInputElement;
    fireEvent.change(input, { target: { value: "120" } });
    const tableSection = screen.getByText("最近记录").closest("section");
    if (tableSection === null) throw new Error("table block missing");
    fireEvent.click(within(tableSection).getByText("保存"));

    await waitFor(() => expect(updates).toEqual([{ reps: 120 }]));
  });
});
