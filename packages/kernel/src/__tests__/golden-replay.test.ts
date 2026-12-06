import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { replayAgentStateFromLog, type ExecutionLogEntry, type JsonObject } from "../index.js";

/**
 * Cross-SDK golden replay lock (TypeScript side). The canonical fixture is
 * snake_case (Python-native), generated from a real run and byte-identical to
 * the copy in agentic-kernel-python. We deep-convert it to the TS camelCase
 * shape, replay, and assert the SAME semantic state. If TS replay semantics
 * drift from Python's, this breaks against the shared oracle.
 */
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

function toCamel(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

function camelize(value: Json): Json {
  if (Array.isArray(value)) {
    return value.map(camelize);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [toCamel(key), camelize(nested)])
    );
  }
  return value;
}

const fixturePath = fileURLToPath(new URL("./fixtures/golden-replay.json", import.meta.url));
const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
  log: Json[];
  expected_state: { [key: string]: Json };
};

describe("cross-SDK golden replay lock", () => {
  it("replays the canonical Python-authored log to the same semantic state", () => {
    const log = fixture.log.map(camelize) as unknown as ExecutionLogEntry[];
    const expected = camelize(fixture.expected_state) as unknown as {
      status: string;
      actions: Array<{ id: string; type: string }>;
      observations: Array<{ id: string }>;
      messages: Array<{ id: string }>;
      step: number;
      toolCallCount: number;
      failureCount: number;
      tokenUsage: {
        inputTokens: number;
        outputTokens: number;
        totalTokens: number;
        model?: string;
      };
      variables: JsonObject;
    };

    const replayed = replayAgentStateFromLog(log, { variables: expected.variables });

    expect(replayed.status).toBe(expected.status);
    expect(replayed.actions.map((a) => a.id)).toEqual(expected.actions.map((a) => a.id));
    expect(replayed.actions.map((a) => a.type)).toEqual(expected.actions.map((a) => a.type));
    expect(replayed.observations.map((o) => o.id)).toEqual(expected.observations.map((o) => o.id));
    expect(replayed.step).toBe(expected.step);
    expect(replayed.toolCallCount).toBe(expected.toolCallCount);
    expect(replayed.failureCount).toBe(expected.failureCount);
    // Compare meaningful token fields; null-metadata (Python) vs absent (TS) is
    // a representational nuance, not a semantic difference.
    expect(replayed.tokenUsage?.inputTokens).toBe(expected.tokenUsage.inputTokens);
    expect(replayed.tokenUsage?.outputTokens).toBe(expected.tokenUsage.outputTokens);
    expect(replayed.tokenUsage?.totalTokens).toBe(expected.tokenUsage.totalTokens);
    expect(replayed.tokenUsage?.model).toBe(expected.tokenUsage.model);
    expect(replayed.messages.map((m) => m.id)).toEqual(expected.messages.map((m) => m.id));
  });
});
