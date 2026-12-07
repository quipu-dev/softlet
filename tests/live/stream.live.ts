/**
 * Live streaming acceptance: the SSE endpoint, a real model, native tool
 * calling. Prints time-to-first-token and the frame mix so a regression in
 * streaming is visible, then checks the page actually grew.
 *
 *   pnpm e2e:stream
 */
import { mkdirSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createDeepSeekPlanner } from "@softlet/planner";
import { createHostServer } from "../../packages/host/src/server.js";
import { discoverModel, loadModelSettings } from "../../packages/host/src/config.js";

const settings = loadModelSettings();
if (settings === undefined) {
  console.log("SKIP e2e:stream: no credentials");
  process.exit(0);
}

const { model, available } = await discoverModel(settings);
console.log(`model: ${model} (${available.length} available)`);

const home = join(process.cwd(), "instances");
mkdirSync(join(home, "instances"), { recursive: true });

const server = createHostServer({
  home,
  planner: createDeepSeekPlanner({ apiKey: settings.apiKey, baseURL: settings.baseURL, model }),
  plannerInfo: { kind: "ai", model }
});

try {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const created = (await (
    await fetch(`${base}/api/instances`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: `stream-${Date.now().toString(36)}` })
    })
  ).json()) as { instance: { id: string } };
  const instanceId = created.instance.id;

  const started = Date.now();
  const response = await fetch(`${base}/api/instances/${instanceId}/messages/stream`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "我想每天做 100 个俯卧撑，帮我记组数和时间。" })
  });

  if (!response.body) throw new Error("no response body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let firstTextAt = 0;
  let firstThinkingAt = 0;
  let text = "";
  let thinking = "";
  const tools: string[] = [];
  let summary: { status?: string; error?: string } | undefined;
  let frames = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let split = buffer.indexOf("\n\n");
    while (split >= 0) {
      const chunk = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      split = buffer.indexOf("\n\n");

      const line = chunk.split("\n").find((entry) => entry.startsWith("data: "));
      if (line === undefined) continue;
      const frame = JSON.parse(line.slice(6)) as Record<string, unknown>;
      frames += 1;

      if (frame.type === "record") {
        const record = frame.record as {
          type: string;
          data: Record<string, unknown>;
        };
        if (record.type === "assistant/partial") {
          const delta = String(record.data.text ?? "");
          const thought = String(record.data.thinking ?? "");
          if (delta !== "" && firstTextAt === 0) firstTextAt = Date.now() - started;
          if (thought !== "" && firstThinkingAt === 0) firstThinkingAt = Date.now() - started;
          text += delta;
          thinking += thought;
        } else if (record.type === "tool/call") {
          tools.push(`start:${String(record.data.toolName)}`);
        } else if (record.type === "tool/result") {
          tools.push(`end:${String(record.data.toolName)}`);
        }
      } else if (frame.type === "done") {
        summary = frame.summary as { status?: string; error?: string };
      } else if (frame.type === "error") {
        throw new Error(String(frame.message));
      }
    }
  }

  console.log(`time to first thinking: ${firstThinkingAt === 0 ? "—" : `${firstThinkingAt}ms`}`);
  console.log(`time to first text:     ${firstTextAt === 0 ? "—" : `${firstTextAt}ms`}`);
  console.log(`frames: ${frames}, text: ${text.length} chars, thinking: ${thinking.length} chars`);
  console.log(`tools: ${tools.join(" → ") || "none"}`);
  console.log(`status: ${summary?.status ?? "missing"}`);

  const detail = (await (await fetch(`${base}/api/instances/${instanceId}`)).json()) as {
    page: { blocks: { type: string }[] };
  };
  console.log(`page: ${detail.page.blocks.map((block) => block.type).join(", ")}`);

  const ok =
    summary?.status === "completed" &&
    firstTextAt > 0 &&
    detail.page.blocks.some((block) => block.type === "form");
  console.log(ok ? "PASS e2e:stream" : "FAIL e2e:stream");
  process.exit(ok ? 0 : 1);
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
