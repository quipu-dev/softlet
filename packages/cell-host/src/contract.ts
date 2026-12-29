/**
 * What this cell's HTTP surface is, as facts.
 *
 * The contract is the cell's own interface, not a platform protocol: it names
 * the endpoints, the event shapes, the limits and the error codes a client can
 * rely on. It deliberately contains no capability booleans, no view hints and
 * no "render this" instructions — presentation is the client's judgement.
 *
 * A contract that lies is worse than no contract. Keep this in step with
 * `main.ts`; `contract.test.ts` asserts the facts that are easy to drift.
 */
import { CELL_LIMITS } from "./tools.js";
import { MAX_AUTO_RESUME } from "./turn.js";
import type { RouteMethod, WiredRoute } from "./wiring.js";

/**
 * Format id of the contract vocabulary. Equality only, like the manifest and
 * session formats: a breaking change to the contract shape mints a new id.
 */
export const CONTRACT_FORMAT = "01MAVSSBHP7QSY1RP1NKK4BBAF";

export type ContractInput = {
  id: string;
  name: string;
  model?: string;
  tools: readonly string[];
  /** Routes wired in by the wiring entries; their descriptions become endpoints. */
  routes?: readonly WiredRoute[];
};

export type Endpoint = {
  method: RouteMethod;
  path: string;
  request?: string;
  response: string;
};

export type EventDescription = {
  type: string;
  fields: readonly string[];
};

/** Endpoints the host itself serves; wired routes are appended to these. */
const BASE_ENDPOINTS: readonly Endpoint[] = [
  { method: "GET", path: "/health", response: "ok, id, cell, planner, model, provider, baseURL, modelSource, key, keyName, error?, tools, revision, generation, bootId, generations?, running, runningSessions, turns" },
  { method: "GET", path: "/api/health", response: "same as /health" },
  { method: "GET", path: "/api/contract", response: "format, cell, tools, concurrency, endpoints, events, history, limits, errors" },
  { method: "GET", path: "/api/catalog", response: "providers, default?, error?" },
  { method: "GET", path: "/api/config", response: "id, name, profile, modelSource, key, defaults?, error?, maxFailures, port, actualPort, contextWindow, revision" },
  { method: "PUT", path: "/api/port", request: "port", response: "port, actualPort" },
  { method: "PUT", path: "/api/max-failures", request: "maxFailures", response: "maxFailures" },
  { method: "PUT", path: "/api/model", request: "profile", response: "profile, modelSource, key, error?" },
  { method: "DELETE", path: "/api/model", response: "profile, modelSource, key, error?" },
  { method: "PUT", path: "/api/defaults", request: "provider, model, thinkingLevel?", response: "defaults, profile, modelSource, key, error?" },
  { method: "GET", path: "/api/attachment/:id", response: "image bytes" },
  { method: "POST", path: "/api/attach", request: "image bytes", response: "image" },
  { method: "GET", path: "/api/raw", request: "path", response: "file bytes" },
  { method: "GET", path: "/api/history", request: "session?, after?", response: "cell, session, head, prefix, items, cursor, hasMore, nextCursor" },
  { method: "GET", path: "/api/sessions", response: "current, sessions" },
  { method: "POST", path: "/api/sessions", request: "title?", response: "current" },
  { method: "POST", path: "/api/sessions/delete", request: "id", response: "ok" },
  { method: "POST", path: "/api/sessions/resume", request: "session?", response: "ok, session, turnId" },
  { method: "POST", path: "/api/sessions/select", request: "id", response: "current" },
  { method: "POST", path: "/api/sessions/rename", request: "id, title", response: "ok, id, title" },
  { method: "GET", path: "/api/jobs", response: "foregroundSeconds, jobs" },
  { method: "GET", path: "/api/jobs/output", request: "id, offset?", response: "offset, next, bytes, text, truncated" },
  { method: "POST", path: "/api/jobs/stop", request: "id", response: "id, stopped, status" },
  { method: "POST", path: "/api/jobs/clear", response: "cleared" },
  { method: "POST", path: "/api/chat", request: "session?, text, images?", response: "text/event-stream of events" },
  { method: "POST", path: "/api/steer", request: "session?, text, images?", response: "steered, session, turnId, seq" },
  { method: "POST", path: "/api/stop", request: "session?", response: "ok, session, turnId" },
  { method: "GET", path: "/api/ui", response: "revision, generation, entry?, css, vendor?" },
  { method: "GET", path: "/api/events", response: "text/event-stream of ready, update, keepalive" },
  { method: "GET", path: "/api/session/stream", request: "session?, after?", response: "text/event-stream: one sync frame, then chat events; ends with the turn" },
  { method: "GET", path: "/api/generations", response: "current, revision, bootId, events, memory, generations" },
  { method: "POST", path: "/api/apply", response: "ok, revision, log, generation?, reloaded?, unchanged?, tools?, addedTools?, removedTools?, generations?, handoff?, bootChanged?" },
  { method: "POST", path: "/api/restart", response: "ok, restarting, interrupted" }
];

const EVENTS: readonly EventDescription[] = [
  { type: "sync", fields: ["cell", "session", "running", "head", "prefix", "items", "cursor"] },
  { type: "text", fields: ["text"] },
  { type: "thinking", fields: ["text"] },
  { type: "tool", fields: ["phase", "toolCallId?", "name", "arguments | text | ok, preview, image?, sourcePath?"] },
  { type: "context", fields: ["block", "label", "mode", "title?", "text", "change?"] },
  { type: "steer", fields: ["seq", "text", "time?", "images?"] },
  { type: "usage", fields: ["input?", "output?", "total?", "cacheRead?", "cacheWrite?", "uncached?", "reasoning?", "estimated?"] },
  { type: "done", fields: ["status", "text"] },
  { type: "error", fields: ["error"] }
];

export type Contract = {
  format: string;
  cell: { id: string; name: string; model?: string };
  tools: readonly string[];
  concurrency: {
    turns: "per-session";
    sameSession: "409";
    autoResume: "all";
    /** Continuations after an unexpected interruption (crash / process restart). */
    maxAttemptsPerTurn: number;
    /** Manual resumes are the reader's choice and are not capped. */
    resumeModes: readonly ("auto" | "manual")[];
  };
  endpoints: readonly Endpoint[];
  events: readonly EventDescription[];
  history: { cursor: "seq"; hasMore: "boolean"; nextCursor: "string | null" };
  limits: ContractLimits;
  errors: readonly number[];
};

/** The limits are this cell's numbers, plus whatever a wired route declares. */
export type ContractLimits = typeof CELL_LIMITS & { requestBodyBytes: number; imageBytes: number } & Record<string, number>;

export function buildContract(input: ContractInput): Contract {
  const routes = input.routes ?? [];
  const endpoints: Endpoint[] = [
    ...BASE_ENDPOINTS,
    ...routes.map((route) => ({
      method: route.method,
      path: route.pattern,
      ...(route.describe.request === undefined ? {} : { request: route.describe.request }),
      response: route.describe.response
    }))
  ];
  const limits: ContractLimits = {
    ...CELL_LIMITS,
    requestBodyBytes: 1_000_000,
    imageBytes: 50 * 1024 * 1024
  };
  for (const route of routes) {
    for (const [name, value] of Object.entries(route.limits ?? {})) {
      const known = limits[name];
      if (known !== undefined && known !== value) {
        throw new Error(`route ${route.method} ${route.pattern} redeclares limit ${name} as ${value} (was ${known})`);
      }
      limits[name] = value;
    }
  }
  return {
    format: CONTRACT_FORMAT,
    cell: {
      id: input.id,
      name: input.name,
      ...(input.model === undefined ? {} : { model: input.model })
    },
    tools: [...input.tools],
    concurrency: {
      turns: "per-session",
      sameSession: "409",
      autoResume: "all",
      maxAttemptsPerTurn: MAX_AUTO_RESUME,
      resumeModes: ["auto", "manual"]
    },
    endpoints,
    events: EVENTS,
    history: { cursor: "seq", hasMore: "boolean", nextCursor: "string | null" },
    limits,
    errors: [400, 403, 404, 405, 409, 413, 500, 503]
  };
}
