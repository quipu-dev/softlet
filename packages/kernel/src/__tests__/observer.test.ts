import { describe, expect, it, vi } from "vitest";
import {
  BasicPolicy,
  CompositeObserver,
  ConsoleObserver,
  FakePlanner,
  InMemoryObserver,
  StreamingObserver,
  createAgentEngine,
  type AgentEvent,
  type AgentRunInput,
  type Observer
} from "../index.js";

const NOW = "2026-05-28T00:00:00.000Z";

function event(id: string): AgentEvent {
  return {
    id,
    runId: "run-1",
    type: "task_started",
    timestamp: NOW,
    payload: {},
    principalId: "user-1",
    tenantId: "tenant-1"
  };
}

function runInput(): AgentRunInput {
  return {
    agent: {
      id: "agent-1",
      name: "Agent",
      role: "assistant",
      goal: "finish",
      instructions: "finish",
      tools: [],
      maxSteps: 4
    },
    task: { id: "task-1", input: "go" },
    host: {
      tenantId: "tenant-1",
      principal: { id: "user-1", type: "user", tenantId: "tenant-1" },
      effectiveScopes: []
    }
  };
}

function finalAnswerEngine() {
  return createAgentEngine({
    planner: new FakePlanner([
      { id: "a-1", type: "final_answer", content: "done", createdAt: NOW }
    ]),
    policy: new BasicPolicy({ maxSteps: 4, allowedTools: [] })
  });
}

describe("StreamingObserver", () => {
  it("delivers a queued event to a later consumer", async () => {
    const stream = new StreamingObserver();
    await stream.emit(event("e-1"));

    const first = await stream.next();
    expect(first).toEqual({ value: expect.objectContaining({ id: "e-1" }), done: false });
  });

  it("resolves a waiting consumer when an event arrives", async () => {
    const stream = new StreamingObserver();
    const pending = stream.next();
    await stream.emit(event("e-2"));

    const result = await pending;
    expect(result.done).toBe(false);
    expect(result.value).toMatchObject({ id: "e-2" });
  });

  it("completes a waiting consumer", async () => {
    const stream = new StreamingObserver();
    const pending = stream.next();
    stream.complete();

    expect(await pending).toEqual({ value: undefined, done: true });
  });

  it("ignores events emitted after completion and reports done", async () => {
    const stream = new StreamingObserver();
    stream.complete();
    await stream.emit(event("e-late"));

    expect(await stream.next()).toEqual({ value: undefined, done: true });
  });

  it("batchEmit enqueues every event in order", async () => {
    const stream = new StreamingObserver();
    await stream.batchEmit([event("b-1"), event("b-2")]);

    expect((await stream.next()).value).toMatchObject({ id: "b-1" });
    expect((await stream.next()).value).toMatchObject({ id: "b-2" });
  });
});

describe("CompositeObserver", () => {
  it("fans emit out to every observer", async () => {
    const a = new InMemoryObserver();
    const b = new InMemoryObserver();
    const composite = new CompositeObserver([a, b]);

    await composite.emit(event("c-1"));

    expect(a.events).toHaveLength(1);
    expect(b.events).toHaveLength(1);
  });

  it("batchEmit uses native batchEmit when present and falls back to emit otherwise", async () => {
    const batchCapable = new InMemoryObserver();
    const emitted: string[] = [];
    const emitOnly: Observer = {
      async emit(e) {
        emitted.push(e.id);
      }
    };
    const composite = new CompositeObserver([batchCapable, emitOnly]);

    await composite.batchEmit([event("d-1"), event("d-2")]);

    expect(batchCapable.events.map((e) => e.id)).toEqual(["d-1", "d-2"]);
    expect(emitted).toEqual(["d-1", "d-2"]);
  });
});

describe("ConsoleObserver", () => {
  it("emits and batch-emits via console.info", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const observer = new ConsoleObserver();
      await observer.emit(event("log-1"));
      await observer.batchEmit([event("log-2"), event("log-3")]);
      expect(info).toHaveBeenCalledTimes(3);
    } finally {
      info.mockRestore();
    }
  });
});

describe("AgentEngine.runStream", () => {
  it("streams runtime events to terminal completion", async () => {
    const events: AgentEvent[] = [];
    for await (const e of finalAnswerEngine().runStream(runInput())) {
      events.push(e);
    }

    const types = events.map((e) => e.type);
    expect(types).toContain("task_started");
    expect(types).toContain("task_completed");
  });

  it("also forwards events to a caller-provided observer (composite path)", async () => {
    const sink = new InMemoryObserver();
    const events: AgentEvent[] = [];
    for await (const e of finalAnswerEngine().runStream({ ...runInput(), observer: sink })) {
      events.push(e);
    }

    expect(events.some((e) => e.type === "task_completed")).toBe(true);
    expect(sink.events.some((e) => e.type === "task_completed")).toBe(true);
  });
});
