/**
 * Browser walkthrough over the DevTools protocol.
 *
 * Boots a headless Chrome outside this script, seeds one instance with a page
 * and rows, then drives the real UI: home, canvas, ball panel, quick pane,
 * history, recycle bin, settings, dark mode and a mobile viewport. Screenshots
 * and console errors land in .tmp/walkthrough/.
 *
 *   pnpm start                        # host on 4319
 *   chrome --headless=new --remote-debugging-port=9222 ...
 *   pnpm tsx tools/walkthrough.ts
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyPatch } from "@softlet/schema";
import {
  archiveRow,
  createInstance,
  ensureTable,
  insertRow,
  instanceDir,
  listInstances,
  listTrash,
  openInstance,
  resolveHome
} from "@softlet/store";

const BASE = process.env.WALKTHROUGH_BASE ?? "http://127.0.0.1:4319";
const CDP = process.env.CDP_URL ?? "http://127.0.0.1:9222";
const OUT = join(process.cwd(), ".tmp", "walkthrough");

type ConsoleEvent = { kind: string; text: string };

const consoleEvents: ConsoleEvent[] = [];
let shotIndex = 0;

function seed(): { id: string; emptyId: string } {
  const home = resolveHome();

  // Keep repeat runs from piling up demo instances.
  for (const meta of listInstances(home)) {
    if (meta.name.startsWith("视觉走查-") || meta.name === "空白软件") {
      rmSync(instanceDir(home, meta.id), { recursive: true, force: true });
    }
  }
  for (const entry of listTrash(home)) {
    if (entry.meta.name === "临时回收站") {
      rmSync(join(home, ".trash", entry.name), { recursive: true, force: true });
    }
  }
  const meta = createInstance(home, `视觉走查-${Date.now().toString(36)}`);
  const instance = openInstance(home, meta.id);

  const patched = applyPatch(instance.page(), {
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
        type: "stat",
        title: "最近 7 天总组数",
        table: "pushups",
        aggregate: "sum",
        field: "reps",
        rangeDays: 7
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
      },
      {
        type: "chart",
        title: "每天组数",
        table: "pushups",
        chartType: "bar",
        xField: "at",
        yField: "reps",
        aggregate: "sum",
        rangeDays: 7
      }
    ]
  });
  if (!patched.ok) throw new Error(patched.errors.join("; "));
  instance.savePage(patched.page, "walkthrough seed");

  ensureTable(instance.db(), "pushups", [
    { name: "reps", kind: "number" },
    { name: "at", kind: "datetime" },
    { name: "note", kind: "text" }
  ]);

  const now = Date.now();
  const rows = [3, 2, 4].map((reps, index) => {
    const at = new Date(now - index * 24 * 60 * 60 * 1000).toISOString();
    return insertRow(instance.db(), "pushups", { reps: reps * 25, at, note: `第 ${index + 1} 天` });
  });
  const last = rows.at(-1);
  if (last !== undefined) archiveRow(instance.db(), "pushups", last.id);

  const empty = createInstance(home, "空白软件");
  const trashed = createInstance(home, "临时回收站");
  openInstance(home, trashed.id).toTrash();

  return { id: meta.id, emptyId: empty.id };
}

async function connect(): Promise<{
  send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  close: () => void;
}> {
  const targets = (await (await fetch(`${CDP}/json/list`)).json()) as {
    type: string;
    webSocketDebuggerUrl: string;
  }[];
  const page = targets.find((target) => target.type === "page");
  if (page === undefined) throw new Error("no page target in CDP");

  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error("CDP socket failed"));
  });

  let nextId = 0;
  const pending = new Map<number, { resolve: (value: never) => void; reject: (error: Error) => void }>();

  socket.onmessage = (message) => {
    const payload = JSON.parse(String(message.data)) as {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      result?: unknown;
      error?: { message: string };
    };

    if (payload.id !== undefined) {
      const entry = pending.get(payload.id);
      if (entry === undefined) return;
      pending.delete(payload.id);
      if (payload.error !== undefined) entry.reject(new Error(payload.error.message));
      else entry.resolve(payload.result as never);
      return;
    }

    if (payload.method === "Runtime.exceptionThrown") {
      const details = payload.params?.exceptionDetails as { text?: string } | undefined;
      consoleEvents.push({ kind: "exception", text: details?.text ?? "unknown exception" });
    }
    if (payload.method === "Runtime.consoleAPICalled") {
      const params = payload.params as { type?: string; args?: { value?: unknown }[] } | undefined;
      if (params?.type === "error") {
        const text = (params.args ?? []).map((arg) => String(arg.value ?? "")).join(" ");
        consoleEvents.push({ kind: "console.error", text });
      }
    }
    if (payload.method === "Log.entryAdded") {
      const entry = payload.params?.entry as { level?: string; text?: string } | undefined;
      if (entry?.level === "error") consoleEvents.push({ kind: "log.error", text: entry.text ?? "" });
    }
  };

  function send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve: resolve as (value: never) => void, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }

  return { send, close: () => socket.close() };
}

type Cdp = Awaited<ReturnType<typeof connect>>;

async function evaluate(cdp: Cdp, expression: string): Promise<unknown> {
  const result = (await cdp.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true
  })) as { result?: { value?: unknown }; exceptionDetails?: { text: string } };
  if (result.exceptionDetails !== undefined) {
    throw new Error(`evaluate failed: ${result.exceptionDetails.text}`);
  }
  return result.result?.value;
}

async function waitFor(cdp: Cdp, selector: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await evaluate(cdp, `Boolean(document.querySelector(${JSON.stringify(selector)}))`);
    if (found === true) return;
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw new Error(`timeout waiting for ${selector}`);
}

async function shot(cdp: Cdp, name: string): Promise<void> {
  const result = (await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true })) as {
    data: string;
  };
  shotIndex += 1;
  const file = join(OUT, `${String(shotIndex).padStart(2, "0")}-${name}.png`);
  writeFileSync(file, Buffer.from(result.data, "base64"));
  console.log(`shot ${file}`);
}

async function clickText(cdp: Cdp, text: string, selector = "button"): Promise<void> {
  const clicked = await evaluate(
    cdp,
    `(() => {
      const nodes = [...document.querySelectorAll(${JSON.stringify(selector)})];
      const target = nodes.find((node) => (node.textContent || "").trim().includes(${JSON.stringify(text)}));
      if (!target) return false;
      target.click();
      return true;
    })()`
  );
  if (clicked !== true) throw new Error(`could not click ${selector} containing "${text}"`);
  await new Promise((resolve) => setTimeout(resolve, 350));
}

async function goto(cdp: Cdp, path: string): Promise<void> {
  await cdp.send("Page.navigate", { url: `${BASE}${path}` });
  await new Promise((resolve) => setTimeout(resolve, 250));
  // Hash-only navigation does not reload the document; reload so every step
  // starts from a clean app shell instead of carrying an older bundle.
  await cdp.send("Page.reload", { ignoreCache: false });
  await new Promise((resolve) => setTimeout(resolve, 900));
}

async function main(): Promise<void> {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });

  const { id, emptyId } = seed();
  console.log(`seeded instance ${id}`);

  const cdp = await connect();
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Log.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false
  });

  // 1. home (navigate first: localStorage is origin-scoped)
  await goto(cdp, "#/");
  await evaluate(cdp, `localStorage.setItem("softlet.theme", "light")`);
  await goto(cdp, "#/");
  await waitFor(cdp, ".home");
  await shot(cdp, "home");

  // 2. canvas
  await goto(cdp, `#/s/${id}`);
  await waitFor(cdp, ".canvas-title");
  await shot(cdp, "canvas");

  // 3. ball panel, chat page
  await clickText(cdp, "", ".ball");
  await waitFor(cdp, ".panel");
  await shot(cdp, "panel-chat");

  // 4. quick pane
  await clickText(cdp, "快捷", ".tab");
  await shot(cdp, "panel-quick");

  // 5. multi-step undo / redo from the quick pane
  await clickText(cdp, "撤销");
  await new Promise((resolve) => setTimeout(resolve, 500));
  await shot(cdp, "undo");
  await clickText(cdp, "", ".ball");
  await clickText(cdp, "快捷", ".tab");
  await clickText(cdp, "重做");
  await new Promise((resolve) => setTimeout(resolve, 500));
  await shot(cdp, "redo");

  // 6. history drawer
  await clickText(cdp, "", ".ball");
  await clickText(cdp, "快捷", ".tab");
  await clickText(cdp, "历史");
  await waitFor(cdp, ".drawer");
  await shot(cdp, "history-drawer");
  await clickText(cdp, "", ".drawer-head button");
  await new Promise((resolve) => setTimeout(resolve, 250));

  // 6. table recycle bin: close panel, toggle archived rows
  await clickText(cdp, "", ".ball");
  await new Promise((resolve) => setTimeout(resolve, 200));
  await clickText(cdp, "回收站", "button");
  await evaluate(cdp, "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
  await new Promise((resolve) => setTimeout(resolve, 200));
  await shot(cdp, "table-recycle");
  await clickText(cdp, "返回记录", "button");

  // 7. edit a row
  await clickText(cdp, "改", "button");
  await shot(cdp, "row-edit");

  // 8. settings: instances
  await goto(cdp, "#/settings");
  await waitFor(cdp, ".settings");
  await shot(cdp, "settings-instances");

  // 9. settings: data + trash
  await clickText(cdp, "数据与存储", ".nav-item");
  await shot(cdp, "settings-data");

  // 10. dark home
  await clickText(cdp, "外观", ".nav-item");
  await evaluate(
    cdp,
    `(() => {
      const select = document.querySelector(".settings-body select");
      if (!select) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
      setter.call(select, "dark");
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`
  );
  await goto(cdp, "#/");
  await shot(cdp, "home-dark");

  // 11. mobile canvas + panel
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true
  });
  await goto(cdp, `#/s/${id}`);
  await shot(cdp, "mobile-canvas");
  await clickText(cdp, "", ".ball");
  await waitFor(cdp, ".panel");
  await shot(cdp, "mobile-panel");

  // Optional: let the real model grow the empty instance in the real browser.
  if (process.env.WALKTHROUGH_LIVE === "1") {
    await goto(cdp, `#/s/${emptyId}`);
    await waitFor(cdp, ".ball");
    // An empty page opens the chat by itself; only click when it is closed.
    const opened = await evaluate(cdp, "Boolean(document.querySelector('.panel'))");
    if (opened !== true) await clickText(cdp, "", ".ball");
    await waitFor(cdp, ".panel");
    await waitFor(cdp, "textarea");
    const filled = await evaluate(
      cdp,
      `(() => {
        const textarea = document.querySelector("textarea");
        if (!textarea) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
        setter.call(textarea, "每天记一次体重，帮我记时间和数值");
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`
    );
    if (filled !== true) throw new Error("could not fill the composer");
    await new Promise((resolve) => setTimeout(resolve, 400));
    await clickText(cdp, "发送", "button");
    await new Promise((resolve) => setTimeout(resolve, 900));
    await shot(cdp, "streaming");
    await waitFor(cdp, ".block", 120_000);
    await evaluate(cdp, "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await new Promise((resolve) => setTimeout(resolve, 300));
    await shot(cdp, "live-grown");
  }

  cdp.close();

  console.log(`\nconsole errors: ${consoleEvents.length}`);
  for (const event of consoleEvents.slice(0, 20)) console.log(`- [${event.kind}] ${event.text}`);
}

await main();
