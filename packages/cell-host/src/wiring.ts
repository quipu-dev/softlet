/**
 * Wiring: how the host finds what it exposes.
 *
 * One file per wiring entry lives under `wiring/`; the host reads that
 * directory and calls each file's `mount(ctx)`. There is no list of tools or
 * routes kept anywhere else, and the directory is the list: adding an exposure
 * is adding a file, removing it is deleting the file.
 *
 * A wiring entry only wires. It names the tools and routes the host serves and
 * points at the code that implements them; the implementation lives wherever it
 * already lives and may be imported from any package. It is not a plugin: no
 * version, no enable switch, no order, no dependency declaration, no permission,
 * no lifecycle. Order is file name and carries no meaning — duplicates and
 * shadowing are errors, never precedence.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ToolRegistry,
  type JsonObject,
  type JsonValue,
  type ToolContext,
  type ToolSideEffectLevel
} from "@softlet/kernel";
import type { AttachmentStore } from "./attachments.js";
import type { JobService } from "./jobs.js";
import type { ApplyResult } from "./state.js";

/** The session and turn a tool call belongs to. */
export type CellRun = { sessionId: string; turnId?: string };

/** What the tool catalog block says about one tool. */
export type ToolPrompt = { snippet: string; guidelines: readonly string[] };

export type WiredTool = {
  name: string;
  /** The model-facing description carried by the request schema. */
  description: string;
  inputSchema: JsonObject;
  sideEffectLevel: ToolSideEffectLevel;
  requiredScopes: string[];
  prompt: ToolPrompt;
  execute(args: JsonObject, context: ToolContext, run: CellRun): JsonValue | Promise<JsonValue>;
};

export const ROUTE_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

export type RouteMethod = (typeof ROUTE_METHODS)[number];

export type WiredRoute = {
  method: RouteMethod;
  /** Path pattern: literal segments and `:name` parameters, e.g. `/api/notes/:id`. */
  pattern: string;
  /** The facts `/api/contract` publishes for this route. */
  describe: { request?: string; response: string };
  /** Numeric limits the route enforces; published with the contract's limits. */
  limits?: Record<string, number>;
  handle(input: RouteInput): boolean | Promise<boolean>;
};

export type RouteInput = {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
};

/** What the host lends a wiring entry: paths, host services, and nothing that grows. */
export type WiringContext = {
  cellRoot: string;
  dataDir: string;
  configHome: string;
  jobs: JobService;
  attachments: AttachmentStore;
  apply(handoff?: { session: string; turnId: string }): Promise<ApplyResult>;
  /** The port the host is actually listening on, once it is listening. */
  baseUrl(): string;
  log(message: string): void;
  /** Test seam: shorten the foreground budget of `shell`. */
  shellForegroundMs?: number;
};

export type Wiring = { tools?: readonly WiredTool[]; routes?: readonly WiredRoute[] };

/** What the host serves: every entry merged and checked. */
export type AssembledWiring = { tools: readonly WiredTool[]; routes: readonly WiredRoute[] };

export type WiringEntry = { mount(ctx: WiringContext): Wiring };

/**
 * The kernel registry for one run: the same tools, bound to this session and
 * turn. The kernel knows nothing about wiring; this is the only adapter.
 */
export function toolRegistry(tools: readonly WiredTool[], run: CellRun): ToolRegistry {
  const registry = new ToolRegistry();
  for (const tool of tools) {
    registry.register({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      sideEffectLevel: tool.sideEffectLevel,
      requiredScopes: [...tool.requiredScopes],
      execute: (args, context) => tool.execute(args, context, run)
    });
  }
  return registry;
}

/**
 * Merge the entries into one wiring, refusing anything the host could only
 * resolve by guessing: a repeated tool name, a repeated or shadowing route, a
 * missing prompt or contract description, two different values for one limit.
 */
export function assemble(wirings: readonly Wiring[]): AssembledWiring {
  const tools: WiredTool[] = [];
  const routes: WiredRoute[] = [];
  const toolNames = new Set<string>();
  const routeKeys = new Set<string>();
  const limits: Record<string, number> = {};

  for (const wiring of wirings) {
    for (const tool of wiring.tools ?? []) {
      if (typeof tool.name !== "string" || tool.name.trim() === "") throw new Error("a tool has no name");
      if (typeof tool.description !== "string" || tool.description.trim() === "") {
        throw new Error(`tool ${tool.name} has no description`);
      }
      if (typeof tool.prompt?.snippet !== "string" || tool.prompt.snippet.trim() === "") {
        throw new Error(`tool ${tool.name} has no prompt snippet`);
      }
      if (!Array.isArray(tool.prompt.guidelines) || tool.prompt.guidelines.some((line) => typeof line !== "string")) {
        throw new Error(`tool ${tool.name} has malformed prompt guidelines`);
      }
      if (typeof tool.execute !== "function") throw new Error(`tool ${tool.name} has no execute`);
      if (toolNames.has(tool.name)) throw new Error(`duplicate tool: ${tool.name}`);
      toolNames.add(tool.name);
      tools.push(tool);
    }
    for (const route of wiring.routes ?? []) {
      const segments = patternSegments(route.pattern);
      if (!ROUTE_METHODS.includes(route.method)) throw new Error(`route ${route.pattern} has no valid method`);
      if (segments === undefined) throw new Error(`route pattern is malformed: ${route.pattern}`);
      if (typeof route.describe?.response !== "string" || route.describe.response.trim() === "") {
        throw new Error(`route ${route.method} ${route.pattern} has no response description`);
      }
      if (typeof route.handle !== "function") throw new Error(`route ${route.method} ${route.pattern} has no handle`);
      const key = `${route.method} ${route.pattern}`;
      if (routeKeys.has(key)) throw new Error(`duplicate route: ${key}`);
      for (const other of routes) {
        if (other.method !== route.method) continue;
        if (patternsOverlap(patternSegments(other.pattern) ?? [], segments)) {
          throw new Error(`routes overlap: ${other.method} ${other.pattern} and ${route.method} ${route.pattern}`);
        }
      }
      for (const [name, value] of Object.entries(route.limits ?? {})) {
        if (typeof value !== "number" || !Number.isFinite(value)) {
          throw new Error(`route ${route.method} ${route.pattern} declares a non-numeric limit ${name}`);
        }
        const seen = limits[name];
        if (seen !== undefined && seen !== value) {
          throw new Error(`limit ${name} declared with two values: ${seen} and ${value}`);
        }
        limits[name] = value;
      }
      routeKeys.add(key);
      routes.push(route);
    }
  }

  return { tools, routes };
}

/** The path a pattern matches, or undefined: literal segments plus `:name` parameters. */
export function matchRoute(pattern: string, pathname: string): Record<string, string> | undefined {
  const expected = patternSegments(pattern);
  const actual = pathname.split("/").slice(1);
  if (expected === undefined || expected.length !== actual.length) return undefined;
  const params: Record<string, string> = {};
  for (let index = 0; index < expected.length; index += 1) {
    const segment = expected[index] ?? "";
    const value = actual[index] ?? "";
    if (segment.startsWith(":")) {
      if (value === "") return undefined;
      try {
        params[segment.slice(1)] = decodeURIComponent(value);
      } catch {
        return undefined;
      }
    } else if (segment !== value) {
      return undefined;
    }
  }
  return params;
}

/** Segments of a pattern, or undefined when it is not a set of absolute segments. */
function patternSegments(pattern: string): string[] | undefined {
  if (typeof pattern !== "string" || !pattern.startsWith("/")) return undefined;
  const parts = pattern.slice(1).split("/");
  for (const part of parts) {
    if (part === "") return undefined;
    if (part.startsWith(":") && !/^:[A-Za-z0-9_]+$/.test(part)) return undefined;
  }
  return parts;
}

/** Two patterns of the same shape match a common path when no segment disagrees literally. */
function patternsOverlap(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index] ?? "";
    const b = right[index] ?? "";
    if (!a.startsWith(":") && !b.startsWith(":") && a !== b) return false;
  }
  return true;
}

/**
 * Read the wiring directory and mount every entry, in file-name order with
 * `core` first. Missing or malformed entries throw: a generation that cannot
 * say what it exposes must not take over serving.
 */
export async function discoverWiring(
  ctx: WiringContext,
  dir: URL | string = new URL("./wiring/", import.meta.url)
): Promise<AssembledWiring> {
  const dirPath = typeof dir === "string" ? dir : fileURLToPath(dir);
  const files = (await readdir(dirPath))
    .filter((name) => name.endsWith(".js") && !name.endsWith(".test.js") && !name.endsWith(".d.js"))
    .sort((left, right) => {
      if (left === right) return 0;
      if (left === "core.js") return -1;
      if (right === "core.js") return 1;
      return left < right ? -1 : 1;
    });
  if (files.length === 0) throw new Error(`no wiring entries in ${dirPath}`);

  const wirings: Wiring[] = [];
  for (const file of files) {
    const module = (await import(pathToFileURL(join(dirPath, file)).href)) as { mount?: unknown };
    if (typeof module.mount !== "function") throw new Error(`wiring ${file}: mount(ctx) is not exported`);
    let wiring: Wiring;
    try {
      wiring = (module.mount as (context: WiringContext) => Wiring)(ctx);
    } catch (error) {
      throw new Error(`wiring ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (wiring === null || typeof wiring !== "object") {
      throw new Error(`wiring ${file}: mount(ctx) did not return a wiring`);
    }
    wirings.push(wiring);
  }
  return assemble(wirings);
}
