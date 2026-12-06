import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHostServer } from "./server.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = createHostServer({ instanceId: "instance-test" });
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
  it("reports health for its instance", async () => {
    const response = await fetch(`${baseUrl}/health`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      instanceId: "instance-test"
    });
  });

  it("runs a task and returns the terminal state with its event trail", async () => {
    const response = await fetch(`${baseUrl}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "hello softlet" })
    });
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      runId: string;
      status: string;
      output: string;
      steps: number;
      events: { type: string }[];
    };

    expect(body.status).toBe("completed");
    expect(body.output).toContain("hello softlet");
    expect(body.steps).toBeGreaterThan(0);
    expect(body.events.map((event) => event.type)).toContain("task_started");
    expect(body.events.at(-1)?.type).toBe("task_completed");
  });

  it("rejects a run without input", async () => {
    const response = await fetch(`${baseUrl}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "  " })
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "input_required" });
  });
});
