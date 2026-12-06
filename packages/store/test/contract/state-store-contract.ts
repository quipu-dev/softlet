// Copied from @agentic-kernel/conformance 0.9.0 at commit 0980daed
// (packages/conformance/src/state-store-contract.ts, Apache-2.0). Modified: imports point at
// @softlet/kernel. Assertions are unchanged. See LICENSE and NOTICE here.

import { describe, expect, it } from "vitest";
import { replayAgentStateFromLog, type StateStore } from "@softlet/kernel";
import { conformanceAgent, conformanceHost, conformanceTask } from "./fixtures.js";

export function stateStoreContract(name: string, createStore: () => StateStore): void {
  describe(`${name} StateStoreContract`, () => {
    it("creates and loads an isolated run", async () => {
      const store = createStore();
      const state = await store.create({
        agent: conformanceAgent(),
        task: conformanceTask(),
        host: conformanceHost()
      });

      const loaded = await store.load(state.runId);
      loaded.variables.mutated = true;

      await expect(store.load(state.runId)).resolves.toMatchObject({
        runId: state.runId,
        taskId: "task-1",
        agentId: "agent-1",
        tenantId: "tenant-1",
        workspaceId: "workspace-1",
        principalId: "user-1",
        variables: {}
      });
    });

    it("saves state with optimistic versioning and append-only logs", async () => {
      const store = createStore();
      const state = await store.create({
        agent: conformanceAgent(),
        task: conformanceTask(),
        host: conformanceHost()
      });

      const saved = await store.save({
        ...state,
        variables: { ready: true }
      });
      await expect(store.load(state.runId)).resolves.toMatchObject({
        variables: { ready: true },
        version: state.version + 1
      });

      await expect(
        store.save({
          ...state,
          variables: { stale: true }
        })
      ).rejects.toMatchObject({
        name: "AgentKernelError",
        code: "STATE_VERSION_CONFLICT"
      });

      const logEntry = await store.appendLog({
        id: "event-1",
        runId: saved.runId,
        type: "state_snapshot",
        timestamp: saved.updatedAt,
        payload: { version: saved.version },
        principalId: saved.principalId,
        tenantId: saved.tenantId,
        workspaceId: saved.workspaceId
      });

      expect(logEntry.sequence).toBeGreaterThan(1);
      await expect(store.listLog(saved.runId)).resolves.toContainEqual(logEntry);
    });

    it("merges task.initialVariables into the created state's variables", async () => {
      const store = createStore();
      const state = await store.create({
        agent: conformanceAgent(),
        task: { ...conformanceTask(), initialVariables: { injected: "value", count: 1 } },
        host: conformanceHost()
      });

      expect(state.variables).toMatchObject({ injected: "value", count: 1 });
      await expect(store.load(state.runId)).resolves.toMatchObject({
        variables: { injected: "value", count: 1 }
      });
    });

    it("rejects saves carrying a mismatched schemaVersion", async () => {
      const store = createStore();
      const state = await store.create({
        agent: conformanceAgent(),
        task: conformanceTask(),
        host: conformanceHost()
      });

      await expect(
        store.save({ ...state, schemaVersion: "0000-00-00.0" as never })
      ).rejects.toMatchObject({
        name: "AgentKernelError",
        code: "STATE_SCHEMA_MISMATCH"
      });
    });

    it("filters execution logs through queryLogs", async () => {
      const store = createStore();
      const state = await store.create({
        agent: conformanceAgent(),
        task: conformanceTask(),
        host: conformanceHost()
      });
      const base = {
        runId: state.runId,
        timestamp: state.createdAt,
        payload: {},
        principalId: state.principalId,
        tenantId: state.tenantId,
        workspaceId: state.workspaceId
      };
      await store.appendLog({ ...base, id: "evt-a", type: "tool_started" });
      await store.appendLog({ ...base, id: "evt-b", type: "tool_completed" });

      const byType = await store.queryLogs(state.runId, { types: ["tool_started"] });
      expect(byType.every((entry) => entry.type === "tool_started")).toBe(true);

      const afterFirst = await store.queryLogs(state.runId, { afterSequence: 1 });
      expect(afterFirst.every((entry) => entry.sequence > 1)).toBe(true);

      const all = await store.listLog(state.runId);
      const page = await store.queryLogs(state.runId, { offset: 1, limit: 1 });
      expect(page).toHaveLength(1);
      expect(page[0]).toEqual(all[1]);
    });

    it("exposes replayable execution logs for created runs", async () => {
      const store = createStore();
      const state = await store.create({
        agent: conformanceAgent(),
        task: conformanceTask(),
        host: conformanceHost()
      });

      const replayed = replayAgentStateFromLog(await store.listLog(state.runId));

      expect(replayed).toMatchObject({
        runId: state.runId,
        taskId: state.taskId,
        agentId: state.agentId,
        tenantId: state.tenantId,
        workspaceId: state.workspaceId,
        principalId: state.principalId,
        status: "running"
      });
    });
  });
}
