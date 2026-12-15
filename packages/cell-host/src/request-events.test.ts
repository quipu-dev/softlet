import { describe, expect, it } from "vitest";
import type { InboxMessage } from "./inbox.js";
import { requestEvents } from "./runner.js";

describe("request events", () => {
  it("announces a steering sentence when the request carries it", () => {
    const fresh: InboxMessage[] = [{ seq: 4, kind: "steer", text: "顺便改标题", time: 123 }];
    expect(requestEvents(fresh)).toEqual([
      { type: "steer", seq: 4, text: "顺便改标题", time: 123 }
    ]);
  });

  it("keeps a block update and a sentence in the request's order", () => {
    const fresh: InboxMessage[] = [
      {
        seq: 1,
        kind: "context",
        text: "<softlet:update>新</softlet:update>",
        block: "project_instructions",
        mode: "update",
        change: { added: ["AGENTS.md"], removed: [] }
      },
      { seq: 2, kind: "steer", text: "人的话", time: 10 },
      { seq: 3, kind: "event", text: "<softlet:event>完成</softlet:event>", block: "job", mode: "event" }
    ];
    expect(requestEvents(fresh).map((event) => event.type)).toEqual(["context", "steer", "context"]);
    expect(requestEvents(fresh)[1]).toMatchObject({ type: "steer", seq: 2, text: "人的话" });
  });
});
