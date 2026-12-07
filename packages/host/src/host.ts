import {
  BasicPolicy,
  InMemoryObserver,
  NoopMemory,
  ToolRegistry,
  createAgentEngine,
  type AgentEvent,
  type AgentResult
} from "@softlet/kernel";
import { createScriptPlanner } from "@softlet/planner";
import { createInstanceStateStore } from "@softlet/store";

export type HostOptions = {
  /** Instance id. Doubles as the kernel tenant id; one instance, one store. */
  instanceId?: string;
};

export type RunSummary = {
  runId: string;
  status: AgentResult["status"];
  steps: number;
  output?: string;
  error?: string;
  approvalId?: string;
  events: AgentEvent[];
};

export type Host = {
  instanceId: string;
  run(input: string): Promise<RunSummary>;
};

/**
 * Wires the kernel for one instance: scripted planner, empty tool registry,
 * in-memory instance store, observer collecting the event trail.
 *
 * No tools and no model call in M0; growth tools arrive with M1.
 */
export function createHost(options: HostOptions = {}): Host {
  const instanceId = options.instanceId ?? "instance-default";
  const observer = new InMemoryObserver();
  const engine = createAgentEngine({
    planner: createScriptPlanner(),
    policy: new BasicPolicy({ maxSteps: 4, allowedTools: [] }),
    stateStore: createInstanceStateStore({ instanceId }),
    toolRegistry: new ToolRegistry(),
    memory: new NoopMemory(),
    observer
  });

  let runCount = 0;

  async function run(input: string): Promise<RunSummary> {
    const sequence = ++runCount;
    const eventsBefore = observer.events.length;

    const result = await engine.run({
      agent: {
        id: "softlet",
        name: "Softlet",
        role: "builder",
        goal: "grow this instance through conversation",
        instructions: "M0 placeholder agent: no tools, no deployment.",
        tools: [],
        maxSteps: 4
      },
      task: { id: `task-${sequence}`, input },
      host: {
        tenantId: instanceId,
        workspaceId: "main",
        principal: { id: "local-user", type: "user", tenantId: instanceId },
        effectiveScopes: ["tool.read"],
        traceId: `trace-${sequence}`
      }
    });

    const events = observer.events.slice(eventsBefore);

    return {
      ...summarize(result),
      // One planning round per `action_selected`; state.step is kernel-internal
      // and stays at 0 for runs that finish on the first action.
      steps: events.filter((event) => event.type === "action_selected").length,
      events
    };
  }

  return { instanceId, run };
}

function summarize(result: AgentResult): Omit<RunSummary, "events" | "steps"> {
  const base = { runId: result.state.runId, status: result.status };

  switch (result.status) {
    case "completed":
    case "waiting_for_user":
      return { ...base, output: result.output };
    case "failed":
      return { ...base, error: result.error };
    case "stopped":
      return { ...base, error: result.reason };
    case "waiting_for_approval":
      return { ...base, approvalId: result.approvalRequest.id };
    case "waiting_for_schedule":
      return { ...base, error: "waiting_for_schedule" };
  }
}
