import { describe, expect, it } from "vitest";
import { buildContract, CONTRACT_VERSION } from "./contract.js";
import { CELL_TOOL_NAMES } from "./tools.js";

const contract = buildContract({
  name: "probe",
  version: "0.1.0",
  model: "probe-model",
  tools: [...CELL_TOOL_NAMES]
});

describe("cell contract", () => {
  it("names the protocol and the cell identity", () => {
    expect(contract.protocol).toBe(CONTRACT_VERSION);
    expect(contract.cell).toEqual({ name: "probe", version: "0.1.0", model: "probe-model" });
    expect(contract.tools).toEqual([...CELL_TOOL_NAMES]);
  });

  it("describes per-session turns, automatic resume and the separate forced budget", () => {
    expect(contract.concurrency).toEqual({
      turns: "per-session",
      sameSession: "409",
      autoResume: "all",
      maxAttemptsPerTurn: 2,
      maxForcedAttemptsPerTurn: 8,
      resumeModes: ["auto", "force", "manual"]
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
    expect(paths).toContain("GET /api/catalog");
    expect(paths).toContain("DELETE /api/model");
    expect(paths).toContain("PUT /api/defaults");
    expect(paths).toContain("POST /api/sessions/rename");
    expect(paths).toContain("GET /api/jobs");
    expect(paths).toContain("GET /api/jobs/output");
    expect(paths).toContain("POST /api/jobs/stop");
    expect(paths).toContain("POST /api/jobs/clear");
    expect(paths).toContain("GET /api/health");
  });

  it("publishes event shapes, limits and error codes as facts", () => {
    expect(contract.events.map((event) => event.type)).toEqual([
      "text",
      "thinking",
      "tool",
      "context",
      "usage",
      "done",
      "error"
    ]);
    expect(contract.history).toEqual({ cursor: "none", hasMore: "boolean", nextCursor: "string | null" });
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
