/**
 * The pre-swap self-check of a generation.
 *
 * A new generation inherits the live `SessionFile` objects on the shared
 * state; if one of them is in a format this build does not know, the swap must
 * be refused while the previous generation keeps serving — never discovered
 * after the code has already appended its own vocabulary to an old header.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SESSION_FORMAT, createSession, type LiveSession } from "@softlet/session";
import { createHost } from "./host.js";
import type { BootApi, SharedState } from "./state.js";
import type { Wiring } from "./wiring.js";

const roots: string[] = [];
const savedEnv = new Map<string, string | undefined>();

function setEnv(name: string, value: string): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  process.env[name] = value;
}

afterEach(() => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function cell(): { root: string; data: string } {
  const root = mkdtempSync(join(tmpdir(), "cell-host-verify-"));
  roots.push(root);
  const data = join(root, "data");
  mkdirSync(data, { recursive: true });
  const config = join(root, "config-home");
  mkdirSync(config, { recursive: true });
  writeFileSync(
    join(root, "agent.json"),
    `${JSON.stringify(
      {
        format: "01M9WJKG022D2QB71QA3JEESPX",
        id: "55555555-5555-4555-8555-555555555555",
        name: "verify-test",
        runtime: { entry: "dist/cell-host/main.js" }
      },
      null,
      2
    )}\n`
  );
  setEnv("SOFTLET_CELL_ROOT", root);
  setEnv("SOFTLET_HOME", data);
  setEnv("SOFTLET_CONFIG_HOME", config);
  return { root, data };
}

/** These tests are about the format check, so the wiring carries nothing. */
const EMPTY_WIRING: Wiring = { tools: [], routes: [] };

const boot: BootApi = {
  apply: async () => ({ ok: false, revision: 0, log: "" }),
  rebindPort: async (port) => port,
  actualPort: () => 0,
  bootId: "verify-test"
};

function sharedState(): SharedState {
  return {
    revision: 0,
    generation: 1,
    sessions: new Map(),
    session: undefined,
    turns: new Map(),
    inboxes: new Map()
  };
}

/** A live session object the way a previous generation left it on the shared state. */
function liveStub(id: string, format: string): LiveSession {
  return {
    id,
    header: { type: "session", format, id, instanceId: "verify-test", createdAt: 1 },
    records: () => [],
    refresh: () => {},
    title: () => undefined,
    append: () => undefined
  };
}

describe("apply pre-flight format check", () => {
  it("passes when every live session is in a format this build knows", async () => {
    const { data } = cell();
    const shared = sharedState();
    const file = createSession(data, "verify-test");
    file.append("turn/user", { text: "hi" });
    shared.sessions.set(file.id, file);
    shared.session = file;

    const host = await createHost(shared, boot, EMPTY_WIRING);
    expect(() => host.verify?.()).not.toThrow();
  });

  it("rejects the swap when a live session is in an unknown format, naming it", async () => {
    const { data } = cell();
    const shared = sharedState();
    const current = createSession(data, "verify-test");
    shared.sessions.set(current.id, current);
    shared.sessions.set("sess-future", liveStub("sess-future", "2099-01-01.1"));
    shared.session = current;

    const host = await createHost(shared, boot, EMPTY_WIRING);
    expect(() => host.verify?.()).toThrow(/sess-future/);
    expect(() => host.verify?.()).toThrow(/2099-01-01\.1/);
  });

  it("rejects the swap when the current session itself is in an unknown format", async () => {
    const { data } = cell();
    const shared = sharedState();
    const current = liveStub("sess-current", "2099-01-01.1");
    shared.sessions.set(current.id, current);
    shared.session = current;

    const host = await createHost(shared, boot, EMPTY_WIRING);
    expect(() => host.verify?.()).toThrow(/sess-current/);
  });

  it("rejects the swap when a session with an active turn is in an unknown format", async () => {
    const { data } = cell();
    const shared = sharedState();
    const current = createSession(data, "verify-test");
    shared.session = current;
    // A turn whose session is no longer in the registry: the check reads the
    // header on disk, so a turn cannot be a way around the format boundary.
    const dir = join(data, "sessions", "sess-running");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "session.jsonl");
    writeFileSync(
      path,
      `${JSON.stringify({ type: "session", format: "2099-01-01.1", id: "sess-running", instanceId: "verify-test", createdAt: 1 })}\n`
    );
    shared.turns.set("sess-running", {
      controller: new AbortController(),
      turnId: "turn-1",
      startedAt: 1
    });

    const host = await createHost(shared, boot, EMPTY_WIRING);
    expect(() => host.verify?.()).toThrow(/sess-running/);
    // The check only reads: the file is exactly as it was.
    expect(readFileSync(path, "utf8")).toContain('"2099-01-01.1"');
  });

  it("recovers past a live session object from an older generation without calling new methods", async () => {
    const { data } = cell();
    const shared = sharedState();
    const current = createSession(data, "verify-test");
    shared.session = current;
    // A predecessor generation's SessionFile: header, records, refresh and
    // append only. New code must judge its log without calling a method that
    // object does not have (the swap crashed once on exactly that).
    const log = [
      { type: "turn/start", seq: 1, time: 1, data: { turnId: "turn-old", text: "hi" } },
      { type: "fixture/foreign", seq: 2, time: 2, data: {} }
    ];
    const header = {
      type: "session" as const,
      format: SESSION_FORMAT,
      id: "sess-older",
      instanceId: "verify-test",
      createdAt: 1
    };
    let appended = 0;
    // Only the cross-generation members exist: no `violations()`, no `path`.
    const older: LiveSession = {
      id: "sess-older",
      header,
      refresh: () => {},
      records: () => [...log],
      title: () => undefined,
      append: () => {
        appended += 1;
        return undefined;
      }
    };
    const dir = join(data, "sessions", "sess-older");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "session.jsonl"), `${JSON.stringify(header)}\n${log.map((r) => JSON.stringify(r)).join("\n")}\n`);
    shared.sessions.set("sess-older", older);

    const host = await createHost(shared, boot, EMPTY_WIRING);
    await expect(host.recover?.()).resolves.toBeUndefined();
    // A log with a foreign record is left alone: no tool result, no turn end.
    expect(appended).toBe(0);
  });

  it("names the format a known session was written in when it is this build's", async () => {
    const { data } = cell();
    const shared = sharedState();
    const file = createSession(data, "verify-test");
    expect(file.header.format).toBe(SESSION_FORMAT);
    shared.sessions.set(file.id, file);
    shared.session = file;

    const host = await createHost(shared, boot, EMPTY_WIRING);
    expect(() => host.verify?.()).not.toThrow();
  });
});
