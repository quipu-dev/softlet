/** The optional HTTP surface a cell offers. Nothing here is a platform protocol. */

export type Health = {
  ok: boolean;
  cell: string;
  version: string;
  planner: string;
  model?: string;
  key: "configured" | "missing";
  tools: string[];
  revision?: number;
};

export type Config = {
  name: string;
  version: string;
  model?: string;
  baseURL?: string;
  reasoning?: string;
  key: "configured" | "missing";
  dataDir: string;
  tools: string[];
  revision?: number;
  manifest: string;
};

export type SessionSummary = { id: string; title?: string; createdAt: number; records: number };

export type Item =
  | { kind: "user"; text: string; time?: number }
  | { kind: "assistant"; text: string; time?: number }
  | { kind: "thinking"; text: string; time?: number }
  | { kind: "tool"; phase: "call"; name: string; arguments: unknown; time?: number }
  | { kind: "tool"; phase: "result"; name: string; ok: boolean; preview: string; time?: number }
  | { kind: "notice"; text: string; time?: number }
  | { kind: "usage"; input?: number; output?: number; time?: number };

export type ChatEvent =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool"; phase: "call"; name: string; arguments: unknown }
  | { type: "tool"; phase: "result"; name: string; ok: boolean; preview: string }
  | { type: "usage"; input?: number; output?: number }
  | { type: "app/changed" }
  | { type: "done"; status: string; text: string }
  | { type: "error"; error: string };

async function readJson<T>(response: Response): Promise<T> {
  const body = (await response.json().catch(() => undefined)) as T | undefined;
  if (!response.ok || body === undefined) throw new Error(`HTTP ${response.status}`);
  return body;
}

export async function getJson<T>(url: string): Promise<T> {
  return readJson<T>(await fetch(url, { headers: { accept: "application/json" } }));
}

export async function postJson<T>(url: string, body?: unknown): Promise<T> {
  return readJson<T>(
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {})
    })
  );
}

/** Stream one turn; `onEvent` sees each SSE frame before the request ends. */
export async function streamChat(
  text: string,
  onEvent: (event: ChatEvent) => void,
  signal: AbortSignal
): Promise<void> {
  const response = await fetch("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
    signal
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({ error: `HTTP ${response.status}` }))) as { error?: string };
    throw new Error(body.error ?? `HTTP ${response.status}`);
  }
  if (response.body === null) throw new Error("no stream");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary >= 0) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      for (const line of frame.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        try {
          onEvent(JSON.parse(line.slice("data: ".length)) as ChatEvent);
        } catch {
          // a frame we cannot read is not worth killing the turn for
        }
      }
      boundary = buffer.indexOf("\n\n");
    }
  }
}
