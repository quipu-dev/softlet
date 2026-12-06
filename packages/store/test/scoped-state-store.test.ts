import { describe, expect, it } from "vitest";
import type { HostContext } from "@softlet/kernel";
import { createInstanceStateStore, InstanceScopeError } from "../src/index.js";

const agent = {
  id: "agent-1",
  name: "Softlet",
  role: "builder",
  goal: "grow",
  instructions: "",
  tools: []
};

const task = { id: "task-1", input: "hello" };

function hostFor(tenantId: string): HostContext {
  return {
    tenantId,
    workspaceId: "main",
    principal: { id: "user-1", type: "user", tenantId },
    effectiveScopes: ["tool.read"]
  };
}

describe("createInstanceStateStore", () => {
  it("creates and loads runs that belong to its instance", async () => {
    const store = createInstanceStateStore({ instanceId: "instance-a" });
    const state = await store.create({ agent, task, host: hostFor("instance-a") });

    await expect(store.load(state.runId)).resolves.toMatchObject({ tenantId: "instance-a" });
  });

  it("refuses to create a run for another instance", async () => {
    const store = createInstanceStateStore({ instanceId: "instance-a" });

    await expect(store.create({ agent, task, host: hostFor("instance-b") })).rejects.toBeInstanceOf(
      InstanceScopeError
    );
  });

  it("refuses to save a state owned by another instance", async () => {
    const store = createInstanceStateStore({ instanceId: "instance-a" });
    const foreign = await createInstanceStateStore({ instanceId: "instance-b" }).create({
      agent,
      task,
      host: hostFor("instance-b")
    });

    await expect(store.save(foreign)).rejects.toMatchObject({
      name: "InstanceScopeError",
      instanceId: "instance-a",
      runTenantId: "instance-b"
    });
  });
});
