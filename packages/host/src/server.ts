import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Planner } from "@softlet/kernel";
import { fieldsForTable, tablesIn, type FieldKind } from "@softlet/schema";
import {
  InstanceError,
  StorageError,
  archiveRow,
  countArchived,
  countRows,
  createInstance,
  ensureTable,
  exportInstance,
  importInstance,
  insertRow,
  listInstances,
  listRows,
  listTrash,
  openInstance,
  purgeTrash,
  resolveHome,
  restoreTrash,
  tableExists,
  unarchiveRow,
  updateRow,
  type Instance,
  type InstanceMeta
} from "@softlet/store";
import { listSessions } from "@softlet/session";
import { InstanceRunner, RunConflictError } from "./runner.js";
import type { ModelRuntime, PlannerInfo } from "./model-service.js";
import {
  APP_VERSION,
  INSTANCE_VERSION,
  KERNEL_VERSION,
  SCHEMA_VERSION,
  SESSION_VERSION
} from "./version.js";

export const DEFAULT_PORT = 4319;
const MAX_BODY_BYTES = 2_000_000;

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

export type ServerOptions = {
  home?: string;
  planner: Planner;
  plannerInfo: PlannerInfo;
  webRoot?: string;
  /** Present when the host owns a writable model profile. */
  models?: ModelRuntime;
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export type InstanceSummary = InstanceMeta & {
  title: string;
  blocks: number;
  tables: number;
  rows: number;
  records: number;
};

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
  // Dev runs from `packages/host/src` and serves the package build; a cell
  // started by `start.js` serves the artifact root instead.
  const webRoot =
    options.webRoot ??
    (process.env.SOFTLET_CELL_ROOT === undefined
      ? fileURLToPath(new URL("../../web/dist/", import.meta.url))
      : join(process.env.SOFTLET_CELL_ROOT, "dist", "web"));
  const runners = new Map<string, InstanceRunner>();
  let planner = options.models?.planner ?? options.planner;
  let plannerInfo = options.models?.info ?? options.plannerInfo;
  /** Abort controllers for runs whose SSE client may have gone away. */
  const activeRuns = new Map<string, AbortController>();

  function runnerFor(id: string): InstanceRunner {
    const cached = runners.get(id);
    if (cached !== undefined) return cached;
    const runner = new InstanceRunner(openInstance(home, id), planner);
    runners.set(id, runner);
    return runner;
  }

  function summaryFor(meta: InstanceMeta): InstanceSummary {
    const instance = openInstance(home, meta.id);
    const page = instance.page();
    const tables = instance.tables();
    const records = listSessions(instance.dir).reduce((total, session) => total + session.records, 0);
    return {
      ...meta,
      title: page.title,
      blocks: page.blocks.length,
      tables: tables.length,
      rows: tables.reduce((total, table) => total + table.rows, 0),
      records
    };
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const segments = url.pathname.split("/").filter((segment) => segment !== "");

    if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/api/health")) {
      send(res, 200, {
        ok: true,
        ...plannerInfo,
        home,
        versions: {
          app: APP_VERSION,
          kernel: KERNEL_VERSION,
          schema: SCHEMA_VERSION,
          session: SESSION_VERSION,
          instance: INSTANCE_VERSION
        }
      });
      return;
    }

    if (segments[0] !== "api") {
      serveStatic(url.pathname, res);
      return;
    }

    if (segments.length === 2 && segments[1] === "settings" && req.method === "GET") {
      send(res, 200, {
        home,
        planner: plannerInfo,
        ...(options.models === undefined ? {} : { model: options.models.config() }),
        versions: {
          app: APP_VERSION,
          kernel: KERNEL_VERSION,
          schema: SCHEMA_VERSION,
          session: SESSION_VERSION,
          instance: INSTANCE_VERSION
        },
        instances: listInstances(home).map((instance) => instance.id)
      });
      return;
    }

    if (segments.length === 3 && segments[1] === "settings" && segments[2] === "model" && req.method === "PUT") {
      if (options.models === undefined) throw new HttpError(404, "model_config_unavailable");
      const body = (await readJson(req)) as { profile?: unknown } | undefined;
      if (body?.profile === undefined) throw new HttpError(400, "profile_required");
      try {
        const model = await options.models.save(body.profile);
        planner = options.models.planner;
        plannerInfo = options.models.info;
        // Cached runners hold the old planner; the next message rebuilds one.
        runners.clear();
        send(res, 200, { model });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
      return;
    }

    if (segments.length === 4 && segments[1] === "settings" && segments[2] === "model" && segments[3] === "test" && req.method === "POST") {
      if (options.models === undefined) throw new HttpError(404, "model_config_unavailable");
      const body = (await readJson(req)) as { profile?: unknown } | undefined;
      send(res, 200, await options.models.test(body?.profile));
      return;
    }

    if (segments.length === 3 && segments[1] === "trash" && segments[2] === "entries" && req.method === "GET") {
      send(res, 200, { entries: listTrash(home) });
      return;
    }

    if (segments.length === 3 && segments[1] === "trash" && req.method === "DELETE") {
      const name = segments[2] ?? "";
      try {
        purgeTrash(home, name);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new HttpError(message.includes("not found") ? 404 : 400, message);
      }
      send(res, 200, { purged: true, name });
      return;
    }

    if (segments[1] !== "instances" && segments[1] !== "trash") throw new HttpError(404, "not_found");

    if (segments[1] === "trash") {
      if (segments.length === 4 && segments[3] === "restore" && req.method === "POST") {
        send(res, 200, { instance: restoreTrash(home, segments[2] ?? "") });
        return;
      }
      throw new HttpError(404, "not_found");
    }

    // /api/instances
    if (segments.length === 2) {
      if (req.method === "GET") {
        send(res, 200, { instances: listInstances(home).map(summaryFor) });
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

    // /api/instances/import
    if (segments.length === 3 && segments[2] === "import" && req.method === "POST") {
      const body = (await readJson(req)) as { bundle?: unknown; name?: unknown } | undefined;
      if (body?.bundle === undefined) throw new HttpError(400, "bundle_required");
      const name = typeof body.name === "string" && body.name.trim() !== "" ? body.name.trim() : undefined;
      send(res, 201, { instance: importInstance(home, body.bundle, name === undefined ? {} : { name }) });
      return;
    }

    const instanceId = segments[2] ?? "";
    const runner = runnerFor(instanceId);
    const instance = runner.instance;

    if (segments.length === 3) {
      if (req.method === "GET") {
        send(res, 200, {
          instance: instance.meta,
          page: runner.page(),
          tables: runner.tables(),
          versions: instance.versions(),
          running: runner.isLocked(),
          session: { id: runner.session().id, createdAt: runner.session().header.createdAt, records: runner.session().records() }
        });
        return;
      }
      if (req.method === "PATCH") {
        const body = (await readJson(req)) as { name?: unknown } | undefined;
        if (typeof body?.name !== "string" || body.name.trim() === "") {
          throw new HttpError(400, "name_required");
        }
        send(res, 200, { instance: instance.rename(body.name.trim()) });
        return;
      }
      if (req.method === "DELETE") {
        send(res, 200, { trashed: instance.toTrash() });
        return;
      }
      throw new HttpError(405, "method_not_allowed");
    }

    if (segments.length === 5 && segments[3] === "messages" && segments[4] === "stream" && req.method === "POST") {
      const streamBody = (await readJson(req)) as { text?: unknown } | undefined;
      if (typeof streamBody?.text !== "string" || streamBody.text.trim() === "") {
        throw new HttpError(400, "text_required");
      }
      if (runner.isLocked()) throw new HttpError(409, "another run is already active for this instance");
      await streamMessage(runner, streamBody.text.trim(), res);
      return;
    }

    if (segments.length === 5 && segments[3] === "messages" && segments[4] === "stop" && req.method === "POST") {
      const controller = activeRuns.get(instanceId);
      if (controller === undefined) throw new HttpError(409, "no_active_run");
      controller.abort();
      send(res, 200, { stopped: true });
      return;
    }

    if (segments.length === 4) {
      const action = segments[3];

      if (action === "messages" && req.method === "POST") {
        const body = (await readJson(req)) as { text?: unknown } | undefined;
        if (typeof body?.text !== "string" || body.text.trim() === "") {
          throw new HttpError(400, "text_required");
        }
        send(res, 200, await runner.run(body.text.trim()));
        return;
      }

      if (action === "session" && req.method === "GET") {
        const after = Number(url.searchParams.get("after") ?? 0);
        const cutoff = Number.isFinite(after) ? after : 0;
        send(res, 200, {
          session: {
            id: runner.session().id,
            createdAt: runner.session().header.createdAt,
            records: runner.session().records().filter((record) => record.seq > cutoff)
          },
          running: runner.isLocked()
        });
        return;
      }

      if (action === "history" && req.method === "GET") {
        send(res, 200, instance.versions());
        return;
      }

      if (action === "export" && req.method === "GET") {
        const payload = JSON.stringify(exportInstance(instance), null, 2);
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "content-disposition": `attachment; filename="${instance.id}.softlet.json"`,
          "content-length": Buffer.byteLength(payload)
        });
        res.end(payload);
        return;
      }
    }

    if (segments.length === 5 && segments[3] === "history" && segments[4] === "checkout" && req.method === "POST") {
      const body = (await readJson(req)) as { seq?: unknown } | undefined;
      if (typeof body?.seq !== "number" || !Number.isInteger(body.seq)) {
        throw new HttpError(400, "seq_required");
      }
      const page = runner.checkout(body.seq);
      send(res, 200, { page, versions: instance.versions() });
      return;
    }

    if (segments.length === 5 && segments[3] === "data" && segments[4] !== undefined) {
      const table = segments[4];
      const page = runner.page();
      if (!tablesIn(page).includes(table)) throw new HttpError(404, "table_not_in_page");

      const db = instance.db();
      if (req.method === "GET") {
        const limit = Number(url.searchParams.get("limit") ?? 20);
        const offset = Number(url.searchParams.get("offset") ?? 0);
        const includeArchived = url.searchParams.get("includeArchived") === "true";
        const exists = tableExists(db, table);
        send(res, 200, {
          table,
          items: exists ? listRows(db, table, { limit, offset, includeArchived }) : [],
          total: exists ? countRows(db, table, { includeArchived }) : 0,
          archived: exists ? countArchived(db, table) : 0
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

        ensureTable(db, table, [...columns].map(([name, kind]) => ({ name, kind })));
        instance.touch();
        send(res, 201, { row: insertRow(db, table, body) });
        return;
      }

      throw new HttpError(405, "method_not_allowed");
    }

    if (segments.length === 6 && segments[3] === "data" && segments[4] !== undefined) {
      const table = segments[4];
      const rowId = Number(segments[5]);
      if (!Number.isInteger(rowId) || rowId < 1) throw new HttpError(400, "invalid_row_id");

      const page = runner.page();
      if (!tablesIn(page).includes(table)) throw new HttpError(404, "table_not_in_page");

      const db = instance.db();
      if (req.method === "PUT") {
        const body = (await readJson(req)) as Record<string, unknown> | undefined;
        if (body === undefined || Array.isArray(body)) throw new HttpError(400, "values_required");
        const row = updateRow(db, table, rowId, body);
        if (row === undefined) throw new HttpError(404, "row_not_found");
        instance.touch();
        send(res, 200, { row });
        return;
      }

      if (req.method === "DELETE") {
        const archived = archiveRow(db, table, rowId);
        if (!archived) throw new HttpError(404, "row_not_found");
        instance.touch();
        send(res, 200, { archived: true, rowId });
        return;
      }

      throw new HttpError(405, "method_not_allowed");
    }

    if (segments.length === 7 && segments[3] === "data" && segments[6] === "restore" && req.method === "POST") {
      const table = segments[4] ?? "";
      const rowId = Number(segments[5]);
      const page = runner.page();
      if (!tablesIn(page).includes(table)) throw new HttpError(404, "table_not_in_page");
      if (!unarchiveRow(instance.db(), table, rowId)) throw new HttpError(404, "row_not_found");
      instance.touch();
      send(res, 200, { restored: true, rowId });
      return;
    }

    throw new HttpError(404, "not_found");
  }

  async function streamMessage(
    runner: InstanceRunner,
    text: string,
    res: ServerResponse
  ): Promise<void> {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no"
    });

    const controller = new AbortController();
    // The run is owned by the host, not by this socket: a refresh or a closed
    // tab stops the writes, not the model call. Only an explicit stop aborts.
    activeRuns.set(runner.instance.id, controller);
    let finished = false;
    res.on("error", () => undefined);

    const write = (payload: unknown): void => {
      if (finished || res.writableEnded || res.destroyed) return;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    const heartbeat = setInterval(() => {
      if (!finished && !res.destroyed) res.write(": ping\n\n");
    }, 15_000);

    try {
      const summary = await runner.run(text, {
        signal: controller.signal,
        // Records are appended as the kernel reports facts, so the live view
        // is the same stream the session keeps.
        onRecord: (record) => write({ v: 1, type: "record", record })
      });

      const { events: _events, ...rest } = summary;
      write({ v: 1, type: "done", summary: rest });
      finished = true;
      if (!res.destroyed) res.end();
    } catch (error) {
      write({ v: 1, type: "error", message: error instanceof Error ? error.message : String(error) });
      finished = true;
      if (!res.destroyed) res.end();
    } finally {
      clearInterval(heartbeat);
      if (activeRuns.get(runner.instance.id) === controller) activeRuns.delete(runner.instance.id);
    }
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
      const status =
        error instanceof HttpError
          ? error.status
          : error instanceof RunConflictError
            ? 409
            : error instanceof InstanceError
              ? 404
              : error instanceof StorageError
                ? 400
                : 500;
      const message = error instanceof Error ? error.message : String(error);
      if (status >= 500) console.error(`[host] ${req.method} ${req.url}: ${message}`);
      if (!res.headersSent) send(res, status, { error: message });
      else res.end();
    });
  });
}
