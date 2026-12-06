// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.js";

const instance = { id: "demo", name: "俯卧撑", createdAt: "2026-12-07T00:00:00.000Z", schemaVersion: 1 };

const detail = {
  instance,
  page: {
    version: 1,
    title: "俯卧撑打卡",
    blocks: [
      {
        type: "form",
        title: "记一组",
        table: "pushups",
        submitLabel: "保存",
        fields: [{ name: "reps", label: "组数", kind: "number", required: true }]
      },
      {
        type: "table",
        title: "最近记录",
        table: "pushups",
        pageSize: 20,
        columns: [{ name: "reps", label: "组数" }]
      }
    ]
  },
  tables: [{ table: "pushups", columns: [{ name: "reps", kind: "number" }] }],
  history: []
};

let posted: unknown[] = [];

function respond(body: unknown) {
  return Promise.resolve({
    ok: true,
    status: 200,
    text: () => Promise.resolve(JSON.stringify(body))
  } as unknown as Response);
}

beforeEach(() => {
  posted = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.endsWith("/data/pushups")) {
        posted.push(JSON.parse(String(init.body)));
        return respond({ row: { id: 2, reps: 120 } });
      }
      if (url === "/health") return respond({ ok: true, kind: "script" });
      if (url === "/api/instances") return respond({ instances: [instance] });
      if (url === "/api/instances/demo") return respond(detail);
      if (url === "/api/instances/demo/data/pushups") {
        return respond({ items: [{ id: 1, reps: 100, at: "2026-12-07T08:00:00.000Z" }], total: 1 });
      }
      return respond({ error: `unhandled ${url}` });
    })
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Softlet UI", () => {
  it("loads the instance, the page blocks and the existing rows", async () => {
    render(<App />);

    await screen.findByText("俯卧撑打卡");
    expect(screen.getByText("记一组")).toBeDefined();
    // "组数" is both a form label and a table column header.
    expect(screen.getAllByText("组数").length).toBeGreaterThan(0);
    await screen.findByText("100");
  });

  it("submits a form row and reports it", async () => {
    render(<App />);
    await screen.findByText("记一组");

    const input = screen.getAllByRole("spinbutton")[0] as HTMLInputElement;
    fireEvent.change(input, { target: { value: "120" } });
    fireEvent.click(screen.getByText("保存"));

    await waitFor(() => expect(posted).toEqual([{ reps: 120 }]));
    await screen.findByText(/已记录一条/);
  });
});
