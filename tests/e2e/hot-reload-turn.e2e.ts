/**
 * A real host generation handing an active turn to the next generation:
 *
 * The model calls `apply` inside a turn. The old generation writes
 * `turn/interrupt {reason:"reload"}` without a duplicate notice, the new
 * generation continues the same turn (mode `reload`) on the same process
 * (same pid, same port), and the model's next request arrives with the tool
 * list from the new generation. The apply result carries the tool facts.
 *
 * The fixture uses the repository's real `dist/` as the boot + host code and a
 * stub `start.js --build-only` that refreshes `dist/` from it, so the test
 * exercises the actual host wrapper without a compiler.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createNetServer } from "node:net";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
const DIST = join(ROOT, "dist");
const scratch: string[] = [];
const children: ChildProcess[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    try {
      child.kill("SIGTERM");
    } catch {
      // already gone
    }
  }
  for (const server of servers.splice(0)) server.close();
  await delay(150);
  for (const directory of scratch.splice(0)) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

const delay = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function freePort(): Promise<number> {
  return new Promise((done, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => done(port));
    });
  });
}

const SSE_HEADERS = {
  "content-type": "text/event-stream",
  "cache-control": "no-cache",
  connection: "keep-alive"
};

function streamText(response: ServerResponse, text: string): void {
  response.writeHead(200, SSE_HEADERS);
  const chunk = (payload: unknown): void => {
    response.write(`data: ${JSON.stringify(payload)}\n\n`);
  };
  chunk({
    id: "fake",
    object: "chat.completion.chunk",
    created: 0,
    model: "probe",
    choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]
  });
  chunk({
    id: "fake",
    object: "chat.completion.chunk",
    created: 0,
    model: "probe",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
  });
  response.write("data: [DONE]\n\n");
  response.end();
}

function streamToolCall(response: ServerResponse, name: string, args: unknown): void {
  response.writeHead(200, SSE_HEADERS);
  const chunk = (payload: unknown): void => {
    response.write(`data: ${JSON.stringify(payload)}\n\n`);
  };
  chunk({
    id: "fake",
    object: "chat.completion.chunk",
    created: 0,
    model: "probe",
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: `call_${name}`,
              type: "function",
              function: { name, arguments: JSON.stringify(args) }
            }
          ]
        },
        finish_reason: null
      }
    ]
  });
  chunk({
    id: "fake",
    object: "chat.completion.chunk",
    created: 0,
    model: "probe",
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
  });
  response.write("data: [DONE]\n\n");
  response.end();
}

describe("hot replacement turn handoff", () => {
  it("hands the running turn to the new generation, which finishes it with the new tool list", async () => {
    if (!existsSync(join(DIST, "cell-host", "main.js"))) throw new Error("run pnpm build first");
    const requests: Array<{ tools: string[]; body: string }> = [];
    const model = createServer((request: IncomingMessage, response: ServerResponse) => {
      if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
        response.statusCode = 404;
        response.end("{}");
        return;
      }
      let body = "";
      request.on("data", (chunk) => (body += String(chunk)));
      request.on("end", () => {
        const parsed = JSON.parse(body) as {
          tools?: Array<{ function?: { name?: string } }>;
          messages?: Array<{ role?: string; content?: unknown }>;
        };
        const names = (parsed.tools ?? [])
          .map((tool) => tool.function?.name)
          .filter((name): name is string => typeof name === "string");
        requests.push({ tools: names, body });
        const sawToolResult = (parsed.messages ?? []).some((message) => message.role === "tool");
        if (!sawToolResult) {
          streamToolCall(response, "apply", {});
        } else {
          streamText(response, "handoff ok");
        }
      });
    });
    servers.push(model);
    const modelPort = await new Promise<number>((done) => {
      model.listen(0, "127.0.0.1", () => {
        const address = model.address();
        done(typeof address === "object" && address !== null ? address.port : 0);
      });
    });

    const port = await freePort();
    const parent = join(ROOT, "tmp");
    mkdirSync(parent, { recursive: true });
    const cell = mkdtempSync(join(parent, "hot-turn-e2e-"));
    scratch.push(cell);
    cpSync(DIST, join(cell, "dist"), { recursive: true });
    mkdirSync(join(cell, "data"), { recursive: true });
    mkdirSync(join(cell, ".config-home"), { recursive: true });
    writeFileSync(
      join(cell, "agent.json"),
      `${JSON.stringify(
        {
          format: "01M9WJKG022D2QB71QA3JEESPX",
          id: "44444444-4444-4444-8444-444444444444",
          name: "hot-turn-e2e",
          runtime: { entry: "dist/cell-host/main.js" }
        },
        null,
        2
      )}\n`
    );
    writeFileSync(
      join(cell, "config.json"),
      `${JSON.stringify(
        {
          port,
          model: {
            provider: "probe",
            baseURL: `http://127.0.0.1:${modelPort}`,
            model: "probe",
            reasoning: "off",
            apiKeyEnv: "DEEPSEEK_API_KEY"
          }
        },
        null,
        2
      )}\n`
    );
    writeFileSync(
      join(cell, "start.js"),
      `import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const cell = process.cwd();
rmSync(join(cell, "dist"), { recursive: true, force: true });
cpSync(process.env.RELOAD_SOURCE, join(cell, "dist"), { recursive: true });
// Each build produces a distinct artifact tree, so apply sees a change.
const counter = join(cell, ".build-count");
const next = (existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0) + 1;
writeFileSync(counter, String(next));
writeFileSync(join(cell, "dist", "cell-host", "build-marker.txt"), String(next));
`
    );

    const child = spawn(process.execPath, [join(cell, "dist", "cell-host", "main.js")], {
      cwd: cell,
      env: {
        ...process.env,
        SOFTLET_CELL_ROOT: cell,
        SOFTLET_HOME: join(cell, "data"),
        SOFTLET_CONFIG_HOME: join(cell, ".config-home"),
        SOFTLET_LAUNCHER: "0",
        DEEPSEEK_API_KEY: "probe-key",
        RELOAD_SOURCE: DIST,
        PORT: String(port)
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    children.push(child);
    let output = "";
    child.stdout?.on("data", (chunk) => (output += String(chunk)));
    child.stderr?.on("data", (chunk) => (output += String(chunk)));

    const base = `http://127.0.0.1:${port}`;
    const health = await (async () => {
      const deadline = Date.now() + 15_000;
      for (;;) {
        try {
          const response = await fetch(`${base}/health`);
          if (response.ok) return (await response.json()) as { pid: number; revision: number; tools: string[] };
        } catch {
          // not listening yet
        }
        if (Date.now() > deadline) throw new Error(`cell never listened\n${output}`);
        await delay(100);
      }
    })();
    expect(health.tools).toContain("apply");

    const chatResponse = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "请调用 apply" })
    });
    expect(chatResponse.status).toBe(200);
    await chatResponse.text();

    // The resumed turn runs in the new generation without a socket of its own;
    // poll history until the new generation's answer lands.
    const finalHistory = await (async () => {
      const deadline = Date.now() + 20_000;
      for (;;) {
        const history = (await (await fetch(`${base}/api/history`)).json()) as {
          session?: string;
          head?: Array<{ kind?: string; text?: string }>;
          items?: Array<{ kind?: string; text?: string }>;
        };
        const said = [...(history.head ?? []), ...(history.items ?? [])].some(
          (message) => message.kind === "assistant" && message.text === "handoff ok"
        );
        if (said) return history;
        if (Date.now() > deadline) throw new Error(`turn never resumed\n${output}\n${JSON.stringify(history)}`);
        await delay(100);
      }
    })();

    expect([...(finalHistory.head ?? []), ...(finalHistory.items ?? [])].some((message) => message.text === "handoff ok")).toBe(true);
    expect(requests.length).toBe(2);
    // The reload handoff continues at the tool boundary: the model reads the
    // apply result and nothing else — no interruption notice, no second prompt.
    expect(requests[1]?.body).not.toContain("代码热替换");
    expect(requests[1]?.body).toContain('"reloaded\\":true');
    expect(requests[1]?.tools).toContain("apply");

    const after = (await (await fetch(`${base}/health`)).json()) as {
      pid: number;
      revision: number;
      tools: string[];
      turns: unknown[];
    };
    expect(after.pid).toBe(health.pid);
    expect(after.revision).toBe(1);
    expect(after.turns).toEqual([]);

    const sessionId = finalHistory.session ?? "";
    const records = readFileSync(join(cell, "data", "sessions", sessionId, "session.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as { type: string; data: Record<string, unknown> });
    expect(
      records.some(
        (record) =>
          record.type === "turn/end" && record.data.status === "interrupted" && record.data.reason === "reload"
      )
    ).toBe(true);
    expect(records.some((record) => record.type === "turn/resume" && record.data.mode === "reload")).toBe(true);
    // The reader still sees one notice row; it is marked silent so it never
    // enters the model's context.
    const reloadNotices = records.filter(
      (record) =>
        record.type === "message/notice" &&
        typeof record.data.text === "string" &&
        record.data.text.includes("代码热替换")
    );
    expect(reloadNotices.length).toBe(1);
    expect(reloadNotices[0]?.data.silent).toBe(true);
    const applyResult = records.find(
      (record) =>
        record.type === "message/tool" &&
        typeof record.data.text === "string" &&
        record.data.text.includes('"reloaded":true')
    );
    expect(applyResult?.data.text).toContain('"tools":');
    expect(applyResult?.data.text).toContain("apply");
    expect(records.some((record) => record.type === "turn/end" && record.data.status === "done")).toBe(true);
    expect(output).toContain("hot-reloaded generation");

    // The replaced generation is retired once nothing holds it, and a
    // retained snapshot can be restored as a fresh generation.
    type GenerationsBody = {
      current: number;
      revision: number;
      events: string;
      memory: { rss: number; heapUsed: number };
      generations: Array<{ sequence: number; status: string; digest: string; tools: string[]; requests: number; turns: number }>;
    };
    const generations = await (async () => {
      const deadline = Date.now() + 10_000;
      for (;;) {
        const body = (await (await fetch(`${base}/api/generations`)).json()) as GenerationsBody;
        const first = body.generations.find((generation) => generation.sequence === 1);
        if (first?.status === "retired") return body;
        if (Date.now() > deadline) throw new Error(`generation 1 never retired: ${JSON.stringify(body)}`);
        await delay(100);
      }
    })();
    expect(generations.events).toBe("boot");
    expect(generations.current).toBe(2);
    expect(generations.generations.map((generation) => [generation.sequence, generation.status])).toEqual([
      [1, "retired"],
      [2, "serving"]
    ]);
    expect(generations.memory.rss).toBeGreaterThan(0);

    const rolled = await fetch(`${base}/api/rollback`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ generation: 1 })
    });
    expect(rolled.status).toBe(200);
    const rolledBody = (await rolled.json()) as { ok: boolean; reloaded: boolean; generation: number; rolledBackTo: number; revision: number };
    expect(rolledBody).toMatchObject({ ok: true, reloaded: true, generation: 3, rolledBackTo: 1, revision: 2 });
    const afterRollback = (await (await fetch(`${base}/health`)).json()) as { pid: number; revision: number; generation: number };
    expect(afterRollback.pid).toBe(health.pid);
    expect(afterRollback.revision).toBe(2);
    expect(afterRollback.generation).toBe(3);
  });
});
