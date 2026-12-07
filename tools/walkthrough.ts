/**
 * Browser walkthrough over the DevTools protocol: open the shell, open the ball
 * panel, visit settings, and fail on console errors.
 *
 *   pnpm start          # cell on 4319
 *   chrome --headless=new --remote-debugging-port=9222 ...
 *   pnpm walkthrough
 *
 * Screenshots land in `.tmp/walkthrough/`.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const BASE = process.env.WALKTHROUGH_BASE ?? "http://127.0.0.1:4319";
const CDP = process.env.CDP_URL ?? "http://127.0.0.1:9222";
const OUT = join(process.cwd(), ".tmp", "walkthrough");

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };

const version = (await (await fetch(`${CDP}/json/version`)).json()) as { webSocketDebuggerUrl: string };
const socket = new WebSocket(version.webSocketDebuggerUrl);
const pending = new Map<number, Pending>();
const consoleErrors: string[] = [];
let nextId = 1;
let sessionId: string | undefined;

await new Promise<void>((done, fail) => {
  socket.addEventListener("open", () => done());
  socket.addEventListener("error", () => fail(new Error(`cannot reach CDP at ${CDP}`)));
});

socket.addEventListener("message", (event) => {
  const message = JSON.parse(String(event.data)) as {
    id?: number;
    method?: string;
    params?: Record<string, unknown>;
    result?: unknown;
    error?: { message?: string };
  };
  if (message.id !== undefined) {
    const waiter = pending.get(message.id);
    if (waiter === undefined) return;
    pending.delete(message.id);
    if (message.error !== undefined) waiter.reject(new Error(message.error.message ?? "CDP error"));
    else waiter.resolve(message.result);
    return;
  }
  if (message.method === "Runtime.consoleAPICalled" && message.params?.type === "error") {
    consoleErrors.push(JSON.stringify(message.params.args ?? []));
  }
  if (message.method === "Log.entryAdded") {
    const entry = message.params?.entry as { level?: string; text?: string } | undefined;
    if (entry?.level === "error") consoleErrors.push(entry.text ?? "");
  }
});

function send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
  const id = nextId++;
  const payload = { id, method, params, ...(sessionId === undefined ? {} : { sessionId }) };
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify(payload));
  });
}

async function evaluate<T>(expression: string): Promise<T> {
  const result = (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as {
    result?: { value?: T };
  };
  return result.result?.value as T;
}

async function shot(name: string): Promise<void> {
  const result = (await send("Page.captureScreenshot", { format: "png" })) as { data?: string };
  if (result.data !== undefined) writeFileSync(join(OUT, `${name}.png`), Buffer.from(result.data, "base64"));
}

async function waitFor(expression: string, timeout = 15_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if ((await evaluate<boolean>(`Boolean(${expression})`)) === true) return;
    await new Promise((wait) => setTimeout(wait, 150));
  }
  throw new Error(`timed out waiting for ${expression}`);
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

const target = (await send("Target.createTarget", { url: "about:blank" })) as { targetId: string };
const attached = (await send("Target.attachToTarget", { targetId: target.targetId, flatten: true })) as {
  sessionId: string;
};
sessionId = attached.sessionId;

await send("Page.enable");
await send("Runtime.enable");
await send("Log.enable");
await send("Page.navigate", { url: BASE });
await waitFor("document.querySelector('.ball')");

const steps: string[] = [];
steps.push(`title: ${await evaluate<string>("document.title")}`);
await shot("01-stage");

await evaluate("document.querySelector('.ball').click()");
await waitFor("document.querySelector('.panel.open')");
await shot("02-panel");

await evaluate("window.location.hash = '#/settings'");
await waitFor("document.querySelector('.settings')");
steps.push(`settings: ${await evaluate<string>("document.querySelector('.settings h1').textContent")}`);
await shot("03-settings");

await evaluate("document.querySelector('.settings header button').click()");
await waitFor("!document.querySelector('.settings')");

if (consoleErrors.length > 0) {
  console.error(`FAIL ${consoleErrors.length} console error(s)`);
  for (const error of consoleErrors.slice(0, 5)) console.error(`  - ${error.slice(0, 200)}`);
  process.exit(1);
}

for (const step of steps) console.log(`PASS ${step}`);
console.log(`PASS shell walkthrough (screenshots in ${OUT})`);
socket.close();
