// Copied from @agentic-kernel/conformance 0.9.0 at commit 0980daed
// (packages/conformance/src/fixtures.ts, Apache-2.0). Modified: imports point at
// @softlet/kernel. Assertions are unchanged. See LICENSE and NOTICE here.

import { AGENT_KERNEL_SCHEMA_VERSION } from "@softlet/kernel";
import type { Agent, AgentState, HostContext, Task } from "@softlet/kernel";

export const CONFORMANCE_NOW = "2026-05-28T00:00:00.000Z";

export function conformanceAgent(): Agent {
  return {
    id: "agent-1",
    name: "Agent",
    role: "tester",
    goal: "test",
    instructions: "test",
    tools: ["echo"]
  };
}

export function conformanceTask(): Task {
  return {
    id: "task-1",
    input: "hello"
  };
}

export function conformanceHost(): HostContext {
  return {
    tenantId: "tenant-1",
    workspaceId: "workspace-1",
    principal: {
      id: "user-1",
      type: "user",
      tenantId: "tenant-1"
    },
    effectiveScopes: ["tool.read"],
    traceId: "trace-1"
  };
}

export function conformanceState(): AgentState {
  return {
    taskId: "task-1",
    agentId: "agent-1",
    runId: "run-1",
    tenantId: "tenant-1",
    workspaceId: "workspace-1",
    principalId: "user-1",
    effectiveScopes: ["tool.read"],
    status: "running",
    step: 0,
    messages: [],
    actions: [],
    observations: [],
    variables: {},
    failureCount: 0,
    toolCallCount: 0,
    schemaVersion: AGENT_KERNEL_SCHEMA_VERSION,
    createdAt: CONFORMANCE_NOW,
    updatedAt: CONFORMANCE_NOW,
    version: 0
  };
}
