import type { AddressInfo } from "node:net";
import { createHostServer } from "../apps/host/src/server.ts";

/**
 * Boots the host on an ephemeral port and exercises it over HTTP, the way the
 * browser shell will. Run with `pnpm smoke`.
 */
const server = createHostServer({ instanceId: "smoke" });

try {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const health = (await (await fetch(`${baseUrl}/health`)).json()) as {
    ok?: boolean;
    instanceId?: string;
  };
  if (health.ok !== true || health.instanceId !== "smoke") {
    throw new Error(`health check failed: ${JSON.stringify(health)}`);
  }

  const response = await fetch(`${baseUrl}/runs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: "hello from smoke" })
  });
  const body = (await response.json()) as {
    runId: string;
    status: string;
    steps: number;
    output?: string;
    events: { type: string }[];
  };

  if (response.status !== 200 || body.status !== "completed" || body.runId === undefined) {
    throw new Error(`run failed: ${response.status} ${JSON.stringify(body)}`);
  }
  if (body.events.at(-1)?.type !== "task_completed") {
    throw new Error(`unexpected last event: ${body.events.at(-1)?.type ?? "none"}`);
  }

  const trail = body.events.map((event) => event.type).join(" -> ");
  console.log(`smoke ok: ${body.runId} status=${body.status} steps=${body.steps}`);
  console.log(`events: ${trail}`);
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
