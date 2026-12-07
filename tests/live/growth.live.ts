/**
 * Live acceptance: the same loop as tests/e2e/growth.test.ts, but planned by a
 * real model. Skipped (exit 0) when no credentials are configured, so `verify`
 * stays green on a machine without a key.
 *
 *   pnpm e2e:live
 */
import { mkdirSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createDeepSeekPlanner } from "@softlet/planner";
import { createHostServer } from "../../packages/host/src/server.js";
import { discoverModel, loadModelSettings } from "../../packages/host/src/config.js";

const settings = loadModelSettings();

if (settings === undefined) {
  console.log("SKIP e2e:live: no credentials (DEEPSEEK_API_KEY or the per-user credentials file)");
  process.exit(0);
}

const { model, available } = await discoverModel(settings);
console.log(`model: ${model} (${available.length} available, key from ${settings.source})`);

const home = join(process.cwd(), "instances");
mkdirSync(join(home, "instances"), { recursive: true });

const server = createHostServer({
  home,
  planner: createDeepSeekPlanner({ apiKey: settings.apiKey, baseURL: settings.baseURL, model }),
  plannerInfo: { kind: "ai", model }
});

try {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const created = (await (
    await fetch(`${baseUrl}/api/instances`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: `live-${Date.now().toString(36)}` })
    })
  ).json()) as { instance: { id: string } };

  const instanceId = created.instance.id;
  const started = Date.now();

  const first = (await (
    await fetch(`${baseUrl}/api/instances/${instanceId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "我想每天做 100 个俯卧撑，帮我记组数和时间。" })
    })
  ).json()) as {
    runId: string;
    status: string;
    output?: string;
    error?: string;
    approval?: { id: string; toolName?: string };
    events: { type: string }[];
  };

  console.log(`step 1: ${first.status} in ${Date.now() - started}ms, ${first.events.length} events`);
  if (first.error !== undefined) console.log(`  error: ${first.error}`);

  let final = first;
  if (first.status === "waiting_for_approval" && first.approval !== undefined) {
    final = (await (
      await fetch(`${baseUrl}/api/instances/${instanceId}/approvals`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId: first.runId, decision: "approved" })
      })
    ).json()) as typeof first;
    console.log(`step 2: ${final.status}, ${final.events.length} events`);
  }

  const detail = (await (await fetch(`${baseUrl}/api/instances/${instanceId}`)).json()) as {
    page: { title: string; blocks: { type: string; table?: string; fields?: { name: string }[] }[] };
  };

  const blocks = detail.page.blocks;
  console.log(`page: ${blocks.length} blocks [${blocks.map((block) => block.type).join(", ")}]`);

  const form = blocks.find((block) => block.type === "form");
  if (form?.table === undefined) {
    console.log("FAIL: model did not grow a form; the page stayed empty");
    process.exit(1);
  }

  const inserted = await fetch(`${baseUrl}/api/instances/${instanceId}/data/${form.table}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reps: 100, at: new Date().toISOString(), note: "live e2e" })
  });
  console.log(`insert: ${inserted.status} into ${form.table}`);
  if (inserted.status !== 201) process.exit(1);

  const rows = (await (
    await fetch(`${baseUrl}/api/instances/${instanceId}/data/${form.table}`)
  ).json()) as { total: number };
  console.log(`rows: ${rows.total}`);

  console.log(`PASS e2e:live (${Date.now() - started}ms total, instance ${instanceId})`);
  process.exit(rows.total >= 1 && final.status === "completed" ? 0 : 1);
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
