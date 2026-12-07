import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScriptPlanner } from "@softlet/planner";
import { createHostServer } from "../packages/host/src/server.ts";

/**
 * Boots the host on an ephemeral port and walks the HTTP surface the browser
 * uses. Run with `pnpm smoke`.
 */
const home = mkdtempSync(join(tmpdir(), "softlet-smoke-"));
const server = createHostServer({
  home,
  planner: createScriptPlanner(),
  plannerInfo: { kind: "script" }
});

try {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const health = (await (await fetch(`${baseUrl}/health`)).json()) as { ok?: boolean; kind?: string };
  if (health.ok !== true || health.kind !== "script") {
    throw new Error(`health failed: ${JSON.stringify(health)}`);
  }

  const created = (await (
    await fetch(`${baseUrl}/api/instances`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "smoke" })
    })
  ).json()) as { instance: { id: string } };

  const run = (await (
    await fetch(`${baseUrl}/api/instances/${created.instance.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello from smoke" })
    })
  ).json()) as { runId: string; status: string; output?: string; events: { type: string }[] };

  if (run.status !== "completed" || run.events.at(-1)?.type !== "task_completed") {
    throw new Error(`run failed: ${JSON.stringify(run)}`);
  }

  const ui = await fetch(`${baseUrl}/`);
  const uiType = ui.headers.get("content-type") ?? "";
  if (ui.status !== 200 || !uiType.includes("text/html")) {
    throw new Error(`ui not served: ${ui.status} ${uiType}`);
  }

  console.log(`smoke ok: ${run.runId} status=${run.status} events=${run.events.length}`);
  console.log(`ui: ${ui.status} ${uiType}`);
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(home, { recursive: true, force: true });
}
