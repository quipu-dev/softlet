import { describe, expect, it } from "vitest";
import {
  AgentEngine,
  BasicPolicy,
  InMemoryApprovalStore,
  InMemoryStateStore,
  RuleBasedPlanner,
  ToolRegistry,
  createIncrementingIdGenerator,
  type Agent,
  type ApprovalProvider,
  type HostContext,
  type Task
} from "../index.js";

const NOW = "2026-05-28T00:00:00.000Z";

const agent: Agent = {
  id: "agent-1",
  name: "Agent",
  role: "tester",
  goal: "send",
  instructions: "send email",
  tools: ["send_email"],
  maxSteps: 3
};

const task: Task = {
  id: "task-1",
  input: "send"
};

const host: HostContext = {
  tenantId: "tenant-1",
  principal: {
    id: "user-1",
    type: "user",
    tenantId: "tenant-1"
  },
  effectiveScopes: ["tool.write"]
};

describe("approval provider contract", () => {
  it("stores pending approval requests and records resolutions without owning UI", async () => {
    const store = new InMemoryApprovalStore();
    const request = {
      id: "approval-1",
      action: {
        id: "action-1",
        type: "tool_call" as const,
        toolName: "send_email",
        arguments: { to: "a@example.com", body: "hello" },
        createdAt: NOW
      },
      reason: "tool_requires_approval",
      createdAt: NOW
    };

    await store.submit({ runId: "run-1", request, host });
    expect(await store.pending("approval-1")).toMatchObject({
      runId: "run-1",
      request
    });

    await store.resolve({
      approvalId: "approval-1",
      decision: "approved",
      approver: host.principal,
      resolvedAt: NOW
    });
    expect(await store.pending("approval-1")).toBeUndefined();
    expect(await store.resolution("approval-1")).toMatchObject({
      approvalId: "approval-1",
      decision: "approved",
      approver: host.principal
    });
  });

  it("submits runtime approval requests to an optional provider", async () => {
    const submitted: string[] = [];
    const provider: ApprovalProvider = {
      submit: async ({ request }) => {
        submitted.push(request.id);
      }
    };
    const stateStore = new InMemoryStateStore({
      clock: { now: () => NOW },
      idGenerator: createIncrementingIdGenerator("run")
    });
    const registry = new ToolRegistry();
    registry.register({
      name: "send_email",
      description: "Send email",
      inputSchema: { type: "object" },
      sideEffectLevel: "write",
      requiredScopes: ["tool.write"],
      execute: async () => ({ sent: true })
    });
    const engine = new AgentEngine({
      planner: new RuleBasedPlanner([
        {
          when: () => true,
          action: () => ({
            id: "action-1",
            type: "tool_call",
            toolName: "send_email",
            arguments: { to: "a@example.com", body: "hello" },
            createdAt: NOW
          })
        }
      ]),
      policy: new BasicPolicy({
        maxSteps: 3,
        allowedTools: ["send_email"],
        requireApprovalForTools: ["send_email"]
      }),
      stateStore,
      toolRegistry: registry,
      approvalProvider: provider,
      clock: { now: () => NOW },
      idGenerator: createIncrementingIdGenerator("event")
    });

    const result = await engine.run({ agent, task, host });

    expect(result.status).toBe("waiting_for_approval");
    expect(submitted).toEqual(["approval-action-1"]);
  });
});
