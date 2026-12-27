import { describe, expect, it } from "vitest";
import { buildContract, CONTRACT_FORMAT } from "./contract.js";
import { CELL_TOOL_NAMES } from "./tools.js";

const contract = buildContract({
  id: "44444444-4444-4444-8444-444444444444",
  name: "probe",
  model: "probe-model",
  tools: [...CELL_TOOL_NAMES]
});

describe("cell contract", () => {
  it("names the contract format and the cell identity", () => {
    expect(contract.format).toBe(CONTRACT_FORMAT);
    expect(contract.cell).toEqual({
      id: "44444444-4444-4444-8444-444444444444",
      name: "probe",
      model: "probe-model"
    });
    expect(contract.tools).toEqual([...CELL_TOOL_NAMES]);
  });

  it("describes per-session turns, automatic resume and manual continuation", () => {
    expect(contract.concurrency).toEqual({
      turns: "per-session",
      sameSession: "409",
      autoResume: "all",
      maxAttemptsPerTurn: 2,
      resumeModes: ["auto", "manual"]
    });
  });

  it("lists the endpoints a client can rely on", () => {
    const paths = contract.endpoints.map((endpoint) => `${endpoint.method} ${endpoint.path}`);
    expect(paths).toContain("GET /health");
    expect(paths).toContain("GET /api/contract");
    expect(paths).toContain("POST /api/chat");
    expect(paths).toContain("POST /api/stop");
    expect(paths).toContain("POST /api/sessions/resume");
    expect(paths).toContain("POST /api/apply");
    expect(paths).toContain("GET /api/generations");
    expect(paths).not.toContain("POST /api/rollback");
    expect(paths).toContain("GET /api/catalog");
    expect(paths).toContain("DELETE /api/model");
    expect(paths).toContain("PUT /api/max-failures");
    expect(paths).toContain("PUT /api/defaults");
    expect(paths).toContain("POST /api/sessions/rename");
    expect(paths).toContain("GET /api/jobs");
    expect(paths).toContain("GET /api/jobs/output");
    expect(paths).toContain("POST /api/jobs/stop");
    expect(paths).toContain("POST /api/jobs/clear");
    expect(paths).toContain("GET /api/health");
    expect(paths).toContain("GET /api/session/stream");
    expect(paths).toContain("POST /api/restart");
  });

  it("publishes event shapes, limits and error codes as facts", () => {
    expect(contract.events.map((event) => event.type)).toEqual([
      "sync",
      "text",
      "thinking",
      "tool",
      "context",
      "steer",
      "usage",
      "done",
      "error"
    ]);
    expect(contract.events.find((event) => event.type === "steer")?.fields).toEqual(["seq", "text", "time?", "images?"]);
    const apply = contract.endpoints.find((endpoint) => endpoint.method === "POST" && endpoint.path === "/api/apply");
    expect(apply?.response).toContain("bootChanged?");
    expect(contract.history).toEqual({ cursor: "seq", hasMore: "boolean", nextCursor: "string | null" });
    expect(contract.limits).toMatchObject({
      readBytes: 50 * 1024,
      shellBytes: 50 * 1024,
      writeBytes: 200_000,
      jobs: 8,
      requestBodyBytes: 1_000_000,
      imageBytes: 50 * 1024 * 1024
    });
    expect(contract.errors).toContain(409);
  });

  it("does not smuggle a view contract or capability booleans into the data", () => {
    const text = JSON.stringify(contract);
    expect(text).not.toContain("capabilities");
    expect(text).not.toContain("uiHints");
    expect(text).not.toContain('"view"');
  });
});
