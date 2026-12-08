/**
 * A tiny DevTools-protocol client over one WebSocket.
 *
 * Enough for assertions: evaluate an expression, wait for a selector, read
 * console errors. `tools/walkthrough.ts` keeps its own copy because it also
 * screenshots; tools that only need to look can share this.
 */
type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };

export type Cdp = {
  evaluate: <T>(expression: string) => Promise<T>;
  waitFor: (expression: string, timeout?: number) => Promise<void>;
  click: (selector: string) => Promise<void>;
  send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  errors: string[];
  close: () => void;
};

export async function connectCdp(url: string, page: string): Promise<Cdp> {
  const version = (await (await fetch(`${url.replace(/\/+$/, "")}/json/version`)).json()) as {
    webSocketDebuggerUrl: string;
  };
  const socket = new WebSocket(version.webSocketDebuggerUrl);
  const pending = new Map<number, Pending>();
  const errors: string[] = [];
  let nextId = 1;
  let sessionId: string | undefined;

  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as {
      id?: number;
      method?: string;
      params?: { type?: string; args?: unknown[]; entry?: { level?: string; text?: string } };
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
    // A reload creates a fresh document; focus emulation does not survive it,
    // and an unfocused tab gets its timers throttled — a page that polls then
    // looks frozen. Re-assert on every navigation.
    if (message.method === "Page.frameNavigated") {
      void send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => undefined);
      void send("Page.bringToFront").catch(() => undefined);
    }
    if (message.method === "Runtime.consoleAPICalled" && message.params?.type === "error") {
      errors.push(JSON.stringify(message.params.args ?? []));
    }
    if (message.method === "Log.entryAdded") {
      const entry = message.params?.entry as { level?: string; text?: string } | undefined;
      if (entry?.level === "error") errors.push(entry.text ?? "");
    }
  });

  await new Promise<void>((done, reject) => {
    socket.addEventListener("open", () => done());
    socket.addEventListener("error", () => reject(new Error(`cannot reach CDP at ${url}`)));
  });

  const send = (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
    });
  };

  const target = (await send("Target.createTarget", { url: "about:blank" })) as { targetId: string };
  const attached = (await send("Target.attachToTarget", { targetId: target.targetId, flatten: true })) as {
    sessionId: string;
  };
  sessionId = attached.sessionId;
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Log.enable");
  // A background target gets its timers throttled, and a page that polls on an
  // interval then looks frozen. Focus emulation keeps it behaving like a tab
  // someone is looking at.
  await send("Page.bringToFront");
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await send("Page.navigate", { url: page });

  const evaluate = async <T>(expression: string): Promise<T> => {
    const result = (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as {
      result?: { value?: T };
    };
    return result.result?.value as T;
  };

  const waitFor = async (expression: string, timeout = 20_000): Promise<void> => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if ((await evaluate<boolean>(`Boolean(${expression})`)) === true) return;
      await new Promise((wait) => setTimeout(wait, 100));
    }
    throw new Error(`timed out waiting for ${expression}`);
  };

  const click = async (selector: string): Promise<void> => {
    await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  };

  return {
    evaluate,
    waitFor,
    click,
    send,
    errors,
    close: () => socket.close()
  };
}
