import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HostContext } from "@softlet/kernel";
import { FileStateStore, createScopedStateStore } from "../src/index.js";
import { stateStoreContract } from "./contract/state-store-contract.js";

// The upstream contract fixes the fixture tenant to "tenant-1".
stateStoreContract("file-backed store", () => {
  const dir = mkdtempSync(join(tmpdir(), "softlet-store-"));
  return new FileStateStore({ dir });
});

const dirs: string[] = [];

function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "softlet-store-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const agent = { id: "a", name: "A", role: "r", goal: "g", instructions: "", tools: [] };
const task = { id: "t", input: "hello" };
const host: HostContext = {
  tenantId: "tenant-1",
  principal: { id: "u", type: "user", tenantId: "tenant-1" },
  effectiveScopes: []
};

describe("FileStateStore", () => {
  it("keeps a run readable from a second store instance on the same directory", async () => {
    const dir = newDir();
    const first = new FileStateStore({ dir });
    const created = await first.create({ agent, task, host });
    const saved = await first.save({ ...created, variables: { grew: true } });

    const second = new FileStateStore({ dir });
    await expect(second.load(created.runId)).resolves.toMatchObject({
      variables: { grew: true },
      version: saved.version
    });
    await expect(second.listLog(created.runId)).resolves.toHaveLength(1);
  });

  it("keeps the execution log append-only and ordered", async () => {
    const store = new FileStateStore({ dir: newDir() });
    const state = await store.create({ agent, task, host });
    const base = {
      runId: state.runId,
      timestamp: state.createdAt,
      payload: {},
      principalId: "u",
      tenantId: "tenant-1"
    };

    await store.appendLog({ ...base, id: "e2", type: "action_selected" });
    await store.appendLog({ ...base, id: "e3", type: "tool_started" });

    const log = await store.listLog(state.runId);
    expect(log.map((entry) => entry.sequence)).toEqual([1, 2, 3]);
    await expect(store.queryLogs(state.runId, { types: ["tool_started"] })).resolves.toHaveLength(1);
  });

  it("refuses to read or create runs for another instance", async () => {
    const dir = newDir();
    const store = new FileStateStore({ dir });
    const state = await store.create({ agent, task, host });

    const scoped = createScopedStateStore(store, "instance-a");
    await expect(scoped.load(state.runId)).rejects.toMatchObject({ name: "InstanceScopeError" });
    await expect(scoped.create({ agent, task, host })).rejects.toMatchObject({
      name: "InstanceScopeError"
    });
  });
});
