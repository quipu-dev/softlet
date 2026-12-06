import { describe, expect, it } from "vitest";
import {
  AgentEngine,
  BasicPolicy,
  InMemoryObserver,
  InMemoryStateStore,
  createIncrementingIdGenerator,
  createSession,
  replayAgentStateFromLog,
  type Action,
  type AgentContext,
  type Planner
} from "../index.js";

const NOW = "2026-07-11T00:00:00.000Z";
const HOST = {
  tenantId: "t",
  principal: { id: "u", type: "user" as const, tenantId: "t" },
  effectiveScopes: [],
  traceId: "x"
};
const AGENT = {
  id: "a",
  name: "A",
  role: "worker",
  goal: "g",
  instructions: "i",
  tools: [],
  maxSteps: 10
};

/** Asks a question first; afterwards answers with the latest user message it saw. */
class ClarifyingPlanner implements Planner {
  plan(context: AgentContext): Action {
    const lastUser = [...context.recentMessages].reverse().find((m) => m.role === "user");
    if (lastUser === undefined) {
      return { id: "", type: "ask_user", question: "Which environment?", createdAt: "" } as Action;
    }
    return {
      id: "",
      type: "final_answer",
      content: `deploying to ${lastUser.content}`,
      createdAt: ""
    } as Action;
  }
}

function engine(store: InMemoryStateStore, observer = new InMemoryObserver()): AgentEngine {
  return new AgentEngine({
    planner: new ClarifyingPlanner(),
    policy: new BasicPolicy({ maxSteps: 20, allowedTools: [] }),
    stateStore: store,
    observer,
    idGenerator: createIncrementingIdGenerator("id"),
    clock: { now: () => NOW }
  });
}

describe("session / multi-turn", () => {
  it("resume with userMessage answers ask_user and the reply reaches the planner", async () => {
    const store = new InMemoryStateStore();
    const observer = new InMemoryObserver();
    const e = engine(store, observer);

    const turn1 = await e.run({ agent: AGENT, task: { id: "t1", input: "deploy" }, host: HOST });
    expect(turn1.status).toBe("waiting_for_user");

    const turn2 = await e.resume({
      runId: turn1.state.runId,
      agent: AGENT,
      task: { id: "t1", input: "deploy" },
      host: HOST,
      userMessage: "staging"
    });

    expect(turn2).toMatchObject({ status: "completed", output: "deploying to staging" });
    // the reply is durable state
    const userMessages = turn2.state.messages.filter((m) => m.role === "user");
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]).toMatchObject({ content: "staging", createdAt: NOW });
    expect(userMessages[0]!.id).toMatch(/^id-/); // kernel-stamped
    // and observable
    expect(observer.events.some((event) => event.type === "user_message")).toBe(true);
  });

  it("resume without a userMessage leaves a waiting run untouched (previous behavior)", async () => {
    const store = new InMemoryStateStore();
    const e = engine(store);
    const turn1 = await e.run({ agent: AGENT, task: { id: "t1", input: "deploy" }, host: HOST });

    const still = await e.resume({
      runId: turn1.state.runId,
      agent: AGENT,
      task: { id: "t1", input: "deploy" },
      host: HOST
    });
    expect(still.status).toBe("waiting_for_user");
    expect(still.state.messages).toHaveLength(0);
  });

  it("replays user messages so reconstructed state matches live state", async () => {
    const store = new InMemoryStateStore();
    const e = engine(store);
    const turn1 = await e.run({ agent: AGENT, task: { id: "t1", input: "deploy" }, host: HOST });
    const turn2 = await e.resume({
      runId: turn1.state.runId,
      agent: AGENT,
      task: { id: "t1", input: "deploy" },
      host: HOST,
      userMessage: "staging"
    });

    const replayed = replayAgentStateFromLog(await store.listLog(turn2.state.runId), {
      variables: turn2.state.variables
    });
    expect(replayed.messages).toEqual(turn2.state.messages);
    expect(replayed.status).toBe("completed");
    expect(replayed.actions.map((a) => a.id)).toEqual(turn2.state.actions.map((a) => a.id));
  });

  it("exposes empty properties before the first send and refuses approval waits", async () => {
    const store = new InMemoryStateStore();
    const session = createSession(engine(store), { agent: AGENT, host: HOST });
    expect(session.runId).toBeUndefined();
    expect(session.status).toBeUndefined();
    expect(session.lastResult).toBeUndefined();

    const first = await session.send("deploy"); // waiting_for_user
    expect(first.status).toBe("waiting_for_user");
    // Simulate a host-side approval wait: send() must refuse (approvals are a
    // host workflow, not a user turn).
    (session as unknown as { lastResult?: unknown }).lastResult; // getters only — drive via a fresh session below

    const approvalSession = createSession(
      {
        run: async () => ({ ...first, status: "waiting_for_approval" }) as never,
        resume: async () => first
      } as never,
      { agent: AGENT, host: HOST }
    );
    await approvalSession.send("deploy");
    await expect(approvalSession.send("still here?")).rejects.toMatchObject({
      code: "SESSION_NOT_AWAITING_USER"
    });
  });

  it("replays legacy/malformed message payloads gracefully", async () => {
    const base = {
      runId: "run-1",
      timestamp: NOW,
      principalId: "u",
      tenantId: "t",
      schemaVersion: "2026-07-12.1" as const
    };
    const replayed = replayAgentStateFromLog([
      {
        ...base,
        id: "e1",
        sequence: 1,
        type: "task_started",
        payload: { agentId: "a", taskId: "t1", effectiveScopes: [] }
      },
      // legacy reflection event without message fields — ignored for messages
      { ...base, id: "e2", sequence: 2, type: "reflection_injected", payload: { reflection: 1 } },
      // malformed user_message (no content) — ignored
      { ...base, id: "e3", sequence: 3, type: "user_message", payload: { messageId: "m0" } },
      // new-format reflection carries its message
      {
        ...base,
        id: "e4",
        sequence: 4,
        type: "reflection_injected",
        payload: { reflection: 2, messageId: "r1", content: "you appear stuck", createdAt: NOW }
      },
      // user_message without createdAt falls back to the entry timestamp
      {
        ...base,
        id: "e5",
        sequence: 5,
        type: "user_message",
        payload: { messageId: "m1", content: "hello" }
      }
    ]);
    expect(replayed.messages.map((m) => m.id)).toEqual(["r1", "m1"]);
    expect(replayed.messages[1]).toMatchObject({ content: "hello", createdAt: NOW });
    expect(replayed.status).toBe("running"); // was already running — unchanged
  });

  it("createSession chains sends across the clarification loop and seals on completion", async () => {
    const store = new InMemoryStateStore();
    const session = createSession(engine(store), {
      agent: AGENT,
      host: HOST,
      idGenerator: createIncrementingIdGenerator("task")
    });

    const first = await session.send("deploy");
    expect(first.status).toBe("waiting_for_user");
    expect(session.status).toBe("waiting_for_user");

    const second = await session.send("staging");
    expect(second).toMatchObject({ status: "completed", output: "deploying to staging" });
    expect(session.runId).toBe(first.state.runId); // same run, second turn resumed

    await expect(session.send("again")).rejects.toThrow("session_completed");
  });
});
