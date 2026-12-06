import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHost, type Host, type HostOptions } from "./host.js";

export const DEFAULT_PORT = 4319;
const MAX_BODY_BYTES = 1_000_000;

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new Error("request body too large");
    }
    chunks.push(buffer);
  }

  if (size === 0) {
    return undefined;
  }

  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store"
  });
  res.end(payload);
}

export type HostServerOptions = HostOptions & { host?: Host };

/**
 * HTTP surface of the local host. Bound to 127.0.0.1 by the caller: the model
 * credential stays in this process, never in the browser.
 */
export function createHostServer(options: HostServerOptions = {}): Server {
  const host = options.host ?? createHost({ instanceId: options.instanceId });

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (req.method === "GET" && url.pathname === "/health") {
        send(res, 200, { ok: true, instanceId: host.instanceId, kernel: "0.9.0" });
        return;
      }

      if (req.method === "POST" && url.pathname === "/runs") {
        const body = (await readJson(req)) as { input?: unknown } | undefined;
        if (typeof body?.input !== "string" || body.input.trim() === "") {
          send(res, 400, { error: "input_required" });
          return;
        }

        send(res, 200, await host.run(body.input));
        return;
      }

      send(res, 404, { error: "not_found" });
    } catch (error) {
      send(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
}
