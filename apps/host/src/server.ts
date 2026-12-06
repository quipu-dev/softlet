import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Planner } from "@softlet/kernel";
import { fieldsForTable, tablesIn, type FieldKind } from "@softlet/schema";
import {
  countRows,
  createInstance,
  ensureTable,
  insertRow,
  listInstances,
  listRows,
  openInstance,
  resolveHome,
  tableExists,
  type Instance
} from "@softlet/store";
import { InstanceRunner } from "./runner.js";

export const DEFAULT_PORT = 4319;
const MAX_BODY_BYTES = 1_000_000;

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2"
};

export type PlannerInfo = { kind: "ai" | "script"; model?: string };

export type ServerOptions = {
  home?: string;
  planner: Planner;
  plannerInfo: PlannerInfo;
  /** Built UI directory. Defaults to apps/web/dist next to this package. */
  webRoot?: string;
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "request body too large");
    chunks.push(buffer);
  }

  if (size === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_json");
  }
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

function inferKind(value: unknown): FieldKind {
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value)) return "datetime";
  return "text";
}

export function createHostServer(options: ServerOptions): Server {
  const home = options.home ?? resolveHome();
  const webRoot = options.webRoot ?? fileURLToPath(new URL("../../web/dist/", import.meta.url));
  const runners = new Map<string, InstanceRunner>();

  function runnerFor(id: string): InstanceRunner {
    const cached = runners.get(id);
    if (cached !== undefined) return cached;

    const runner = new InstanceRunner(openInstance(home, id), options.planner);
    runners.set(id, runner);
    return runner;
  }

  function instanceFor(id: string): Instance {
    return runnerFor(id).instance;
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const segments = url.pathname.split("/").filter((segment) => segment !== "");

    if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/api/health")) {
      send(res, 200, { ok: true, ...options.plannerInfo, home });
      return;
    }

    if (segments[0] !== "api") {
      serveStatic(url.pathname, res);
      return;
    }

    if (segments[1] !== "instances") throw new HttpError(404, "not_found");

    if (segments.length === 2) {
      if (req.method === "GET") {
        send(res, 200, { instances: listInstances(home) });
        return;
      }
      if (req.method === "POST") {
        const body = (await readJson(req)) as { name?: unknown } | undefined;
        if (typeof body?.name !== "string" || body.name.trim() === "") {
          throw new HttpError(400, "name_required");
        }
        send(res, 201, { instance: createInstance(home, body.name.trim()) });
        return;
      }
      throw new HttpError(405, "method_not_allowed");
    }

    const instanceId = segments[2] ?? "";

    if (segments.length === 3 && req.method === "GET") {
      const runner = runnerFor(instanceId);
      send(res, 200, {
        instance: runner.instance.meta,
        page: runner.page(),
        tables: runner.tables(),
        history: runner.instance.history()
      });
      return;
    }

    if (segments.length === 4 && segments[3] === "messages" && req.method === "POST") {
      const body = (await readJson(req)) as { text?: unknown } | undefined;
      if (typeof body?.text !== "string" || body.text.trim() === "") {
        throw new HttpError(400, "text_required");
      }
      send(res, 200, await runnerFor(instanceId).run(body.text.trim()));
      return;
    }

    if (segments.length === 4 && segments[3] === "approvals" && req.method === "POST") {
      const body = (await readJson(req)) as { runId?: unknown; decision?: unknown } | undefined;
      if (typeof body?.runId !== "string") throw new HttpError(400, "runId_required");
      if (body.decision !== "approved" && body.decision !== "rejected") {
        throw new HttpError(400, "decision_must_be_approved_or_rejected");
      }
      send(res, 200, await runnerFor(instanceId).resolveApproval(body.runId, body.decision));
      return;
    }

    // /api/instances/:id/data/:table
    if (segments.length === 5 && segments[3] === "data" && segments[4] !== undefined) {
      const table = segments[4];
      const instance = instanceFor(instanceId);
      const page = instance.page();
      if (!tablesIn(page).includes(table)) throw new HttpError(404, "table_not_in_page");

      const db = instance.db();
      if (req.method === "GET") {
        const limit = Number(url.searchParams.get("limit") ?? 20);
        const offset = Number(url.searchParams.get("offset") ?? 0);
        const exists = tableExists(db, table);
        send(res, 200, {
          table,
          items: exists ? listRows(db, table, { limit, offset }) : [],
          total: exists ? countRows(db, table) : 0
        });
        return;
      }

      if (req.method === "POST") {
        const body = (await readJson(req)) as Record<string, unknown> | undefined;
        if (body === undefined || Array.isArray(body)) throw new HttpError(400, "row_required");

        const columns = new Map(fieldsForTable(page, table).map((field) => [field.name, field.kind]));
        for (const [key, value] of Object.entries(body)) {
          if (!columns.has(key)) columns.set(key, inferKind(value));
        }

        ensureTable(
          db,
          table,
          [...columns].map(([name, kind]) => ({ name, kind }))
        );
        send(res, 201, { row: insertRow(db, table, body) });
        return;
      }

      throw new HttpError(405, "method_not_allowed");
    }

    throw new HttpError(404, "not_found");
  }

  function serveStatic(pathname: string, res: ServerResponse): void {
    const relative = normalize(pathname === "/" ? "index.html" : pathname.replace(/^\/+/, ""));
    const target = resolve(join(webRoot, relative));

    if (!target.startsWith(resolve(webRoot) + sep)) {
      send(res, 403, { error: "forbidden" });
      return;
    }

    const file = existsSync(target) && statSync(target).isFile() ? target : join(webRoot, "index.html");
    if (!existsSync(file)) {
      send(res, 503, { error: "ui_not_built", hint: "run pnpm build:web" });
      return;
    }

    res.writeHead(200, {
      "content-type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
      "cache-control": "no-cache"
    });
    createReadStream(file).pipe(res);
  }

  return createServer((req, res) => {
    route(req, res).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof Error ? error.message : String(error);
      if (status >= 500) console.error(`[host] ${req.method} ${req.url}: ${message}`);
      if (!res.headersSent) send(res, status, { error: message });
      else res.end();
    });
  });
}
