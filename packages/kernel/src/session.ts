import type { Agent, AgentResult, AgentStatus, HostContext, RunBudget, Task } from "./contracts.js";
import { AgentKernelError } from "./errors.js";
import type { IdGenerator } from "./ids.js";
import { createRandomIdGenerator } from "./ids.js";
import type { Observer } from "./observer.js";
import type { AgentEngine } from "./runtime.js";

export type SessionOptions = {
  agent: Agent;
  host: HostContext;
  /** Generates the task id for the session's first send. Default: random. */
  idGenerator?: IdGenerator;
  budget?: RunBudget;
  observer?: Observer;
};

/**
 * A conversational handle over one task's lifecycle, including its
 * clarification turns. The first `send` starts the run; while the run is
 * `waiting_for_user`, each subsequent `send` resumes it with the reply. After a
 * terminal status the session is sealed (`SESSION_COMPLETED`) — a new task is a
 * new session. Approval and schedule waits are host workflows, not user turns,
 * so `send` refuses them (`SESSION_NOT_AWAITING_USER`).
 */
export type Session = {
  readonly runId: string | undefined;
  readonly status: AgentStatus | undefined;
  readonly lastResult: AgentResult | undefined;
  send(text: string): Promise<AgentResult>;
};

export function createSession(engine: AgentEngine, options: SessionOptions): Session {
  const idGenerator = options.idGenerator ?? createRandomIdGenerator("task");
  let task: Task | undefined;
  let lastResult: AgentResult | undefined;

  async function send(text: string): Promise<AgentResult> {
    if (lastResult === undefined) {
      task = { id: idGenerator.nextId(), input: text };
      lastResult = await engine.run({
        agent: options.agent,
        task,
        host: options.host,
        ...(options.budget === undefined ? {} : { budget: options.budget }),
        ...(options.observer === undefined ? {} : { observer: options.observer })
      });
      return lastResult;
    }

    if (lastResult.status === "waiting_for_user") {
      lastResult = await engine.resume({
        runId: lastResult.state.runId,
        agent: options.agent,
        task: task!,
        host: options.host,
        userMessage: text,
        ...(options.budget === undefined ? {} : { budget: options.budget }),
        ...(options.observer === undefined ? {} : { observer: options.observer })
      });
      return lastResult;
    }

    if (
      lastResult.status === "waiting_for_approval" ||
      lastResult.status === "waiting_for_schedule"
    ) {
      throw new AgentKernelError(
        "SESSION_NOT_AWAITING_USER",
        `session_not_awaiting_user: run is ${lastResult.status}`,
        { runId: lastResult.state.runId, status: lastResult.status }
      );
    }

    throw new AgentKernelError(
      "SESSION_COMPLETED",
      `session_completed: run ended with status ${lastResult.status}`,
      { runId: lastResult.state.runId, status: lastResult.status }
    );
  }

  return {
    get runId() {
      return lastResult?.state.runId;
    },
    get status() {
      return lastResult?.status;
    },
    get lastResult() {
      return lastResult;
    },
    send
  };
}
