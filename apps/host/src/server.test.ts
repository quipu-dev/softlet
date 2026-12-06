import { mkdtempSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createScriptPlanner } from "@softlet/planner";
import { createHostServer } from "./server.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const home = mkdtempSync(join(tmpdir(), "softlet-host-"));
  server = createHostServer({
    home,
    planner: createScriptPlanner(),
    plannerInfo: { kind: "script" },
    webRoot: join(home, "no-ui")
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  );
});

describe("host server", () => {
  it("reports which planner is wired", async () => {
    const response = await fetch(`${baseUrl}/health`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true, kind: "script" });
  });

  it("creates an instance and returns its empty page", async () => {
    const created = await fetch(`${baseUrl}/api/instances`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "打卡" })
    });
    expect(created.status).toBe(201);
    const { instance } = (await created.json()) as { instance: { id: string } };

    const loaded = await fetch(`${baseUrl}/api/instances/${instance.id}`);
    expect(loaded.status).toBe(200);
    await expect(loaded.json()).resolves.toMatchObject({ page: { blocks: [] } });
  });

  it("answers a message through the script planner", async () => {
    const { instance } = (await (
      await fetch(`${baseUrl}/api/instances`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "闲聊" })
      })
    ).json()) as { instance: { id: string } };

    const response = await fetch(`${baseUrl}/api/instances/${instance.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "你好" })
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as { status: string; output: string; events: unknown[] };
    expect(body.status).toBe("completed");
    expect(body.output).toContain("你好");
    expect(body.events.length).toBeGreaterThan(0);
  });

  it("refuses data for a table the page does not use", async () => {
    const { instance } = (await (
      await fetch(`${baseUrl}/api/instances`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "空页面" })
      })
    ).json()) as { instance: { id: string } };

    const response = await fetch(`${baseUrl}/api/instances/${instance.id}/data/pushups`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reps: 10 })
    });
    expect(response.status).toBe(404);
  });
});
