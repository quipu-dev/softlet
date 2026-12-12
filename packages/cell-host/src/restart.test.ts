import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  namesTurn,
  parseRestartIntent,
  readRestartIntent,
  removeRestartIntent,
  RESTART_INTENT_TTL_MS,
  resumeModeFor,
  writeRestartIntent
} from "./restart.js";

let root: string | undefined;

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

const NOW = Date.parse("2026-12-12T07:00:00.000Z");

describe("restart intent", () => {
  it("reads a fresh forced intent and its turns", () => {
    const intent = parseRestartIntent(
      JSON.stringify({
        requestedAt: new Date(NOW - 1000).toISOString(),
        resume: "force",
        turns: [
          { session: "s1", turnId: "t1" },
          { session: "s1", turnId: "t1" },
          { session: "", turnId: "t2" }
        ]
      }),
      NOW
    );
    expect(intent.resume).toBe("force");
    expect(intent.turns).toEqual([{ session: "s1", turnId: "t1" }]);
    expect(namesTurn(intent, "s1", "t1")).toBe(true);
    expect(namesTurn(intent, "s1", "t2")).toBe(false);
    expect(resumeModeFor(intent, "s1", "t1")).toBe("force");
    expect(resumeModeFor(intent, "s1", "t2")).toBe("auto");
    expect(resumeModeFor(undefined, "s1", "t1")).toBe("auto");
  });

  it("degrades old and broken markers to a plain restart", () => {
    // The pre-JSON marker was a bare ISO timestamp.
    expect(parseRestartIntent("2026-12-12T06:59:59.000Z\n", NOW)).toEqual({
      requestedAt: new Date(NOW).toISOString(),
      resume: "auto",
      turns: []
    });
    expect(parseRestartIntent("not json", NOW).resume).toBe("auto");
    expect(parseRestartIntent("", NOW).resume).toBe("auto");
    expect(parseRestartIntent(JSON.stringify({ resume: "force", turns: [{ session: "s", turnId: "t" }] }), NOW).resume).toBe("auto");
  });

  it("drops force when the marker is too old or claims the future", () => {
    const stale = parseRestartIntent(
      JSON.stringify({
        requestedAt: new Date(NOW - RESTART_INTENT_TTL_MS - 1).toISOString(),
        resume: "force",
        turns: [{ session: "s", turnId: "t" }]
      }),
      NOW
    );
    expect(stale.resume).toBe("auto");
    expect(stale.turns).toEqual([]);

    const future = parseRestartIntent(
      JSON.stringify({
        requestedAt: new Date(NOW + 5 * 60 * 1000).toISOString(),
        resume: "force",
        turns: [{ session: "s", turnId: "t" }]
      }),
      NOW
    );
    expect(future.resume).toBe("auto");
  });

  it("round-trips through the marker file and removes it", () => {
    root = mkdtempSync(join(tmpdir(), "cell-restart-"));
    expect(readRestartIntent(root, NOW)).toBeUndefined();
    writeRestartIntent(root, {
      requestedAt: new Date(NOW).toISOString(),
      resume: "force",
      turns: [{ session: "s", turnId: "t" }]
    });
    const read = readRestartIntent(root, NOW);
    expect(read?.resume).toBe("force");
    expect(read?.turns).toEqual([{ session: "s", turnId: "t" }]);
    removeRestartIntent(root);
    expect(readRestartIntent(root, NOW)).toBeUndefined();
  });
});
