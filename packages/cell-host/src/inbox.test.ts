import { describe, expect, it } from "vitest";
import { SESSION_FORMAT, type LiveSession, type SessionRecord } from "@softlet/session";
import { SessionInbox } from "./inbox.js";

/** Only `append` is used here, so a growing array is a whole session. */
function fakeSession(log: SessionRecord[] = []): LiveSession & { log: SessionRecord[] } {
  const records = [...log];
  const session = {
    log: records,
    id: "sess-fake",
    header: { type: "session", format: SESSION_FORMAT, id: "sess-fake", instanceId: "test", createdAt: 0 },
    refresh: () => {},
    title: () => undefined,
    records: () => [...records],
    append: (type: string, data: Record<string, unknown>) => {
      const record: SessionRecord = { type, seq: records.length + 1, time: records.length + 1, data };
      records.push(record);
      return record;
    }
  };
  return session as unknown as LiveSession & { log: SessionRecord[] };
}

describe("SessionInbox", () => {
  it("writes the message into the log as an ordinary user message", () => {
    const session = fakeSession();
    const inbox = new SessionInbox();
    const delivered = inbox.deliver(session, { text: "顺便把标题改了", turnId: "turn-1" });
    expect(delivered.seq).toBe(1);
    expect(session.log).toHaveLength(1);
    expect(session.log[0]).toMatchObject({
      type: "message/user",
      data: { text: "顺便把标题改了", steer: true, turnId: "turn-1" }
    });
  });

  it("keeps pictures on the record and in the queue", () => {
    const session = fakeSession();
    const inbox = new SessionInbox();
    const image = { id: "sha256:abc", mediaType: "image/webp", bytes: 8, width: 1, height: 1 };
    const delivered = inbox.deliver(session, { text: "看这个", images: [image], turnId: "turn-1" });
    expect(session.log[0]?.data.images).toEqual([image]);
    expect(delivered.images).toEqual([image]);
  });

  it("marks a steering message and a block update apart", () => {
    const session = fakeSession();
    const inbox = new SessionInbox();
    inbox.deliver(session, { text: "人的话", turnId: "turn-1" });
    inbox.deliverContext(session, {
      block: "project_instructions",
      text: '<softlet:update kind="project_instructions">新</softlet:update>',
      digest: "sha256:x",
      turnId: "turn-1"
    });
    expect(inbox.drain(0).map((message) => message.kind)).toEqual(["steer", "context"]);
    expect(session.log.map((record) => record.type)).toEqual(["message/user", "message/context"]);
    expect(session.log[1]?.data).toMatchObject({ mode: "update", digest: "sha256:x" });
  });

  it("queues a finished job as an event that knows no version", () => {
    const session = fakeSession();
    const inbox = new SessionInbox();
    const event = '<softlet:event kind="job">\n后台任务 job-1 已结束\n</softlet:event>';
    inbox.deliverEvent(session, { block: "job", text: event });
    expect(session.log[0]).toMatchObject({ type: "message/context", data: { block: "job", mode: "event" } });
    expect(inbox.drain(0)).toEqual([{ seq: 1, kind: "event", text: event, block: "job", mode: "event" }]);
  });

  it("hands over every event, never a summary", () => {
    const session = fakeSession();
    const inbox = new SessionInbox();
    for (let index = 1; index <= 8; index += 1) {
      inbox.deliverEvent(session, { block: "job", text: `job ${index}` });
    }
    // No collapsing: the request must carry what the projection will carry on
    // the next turn, or the two disagree and the prefix cache pays for it.
    expect(inbox.drain(0).map((message) => message.text)).toEqual([
      "job 1",
      "job 2",
      "job 3",
      "job 4",
      "job 5",
      "job 6",
      "job 7",
      "job 8"
    ]);
  });

  it("hands over what a request has not seen, once", () => {
    const session = fakeSession();
    const inbox = new SessionInbox();
    inbox.deliver(session, { text: "一", turnId: "turn-1" });
    inbox.deliver(session, { text: "二", turnId: "turn-1" });
    expect(inbox.drain(0).map((message) => message.text)).toEqual(["一", "二"]);
    expect(inbox.drain(0)).toEqual([]);
    expect(inbox.size).toBe(0);
  });

  it("drops a message the history already covers, so it is never sent twice", () => {
    const session = fakeSession();
    const inbox = new SessionInbox();
    inbox.deliver(session, { text: "上一回合说过", turnId: "turn-1" });
    // The run projected past this record; it is already history.
    expect(inbox.drain(1)).toEqual([]);
    expect(inbox.size).toBe(0);
  });

  it("keeps the arrival order across a watermark", () => {
    const session = fakeSession();
    const inbox = new SessionInbox();
    inbox.deliver(session, { text: "旧的", turnId: "turn-1" });
    inbox.deliver(session, { text: "新的", turnId: "turn-2" });
    expect(inbox.drain(1).map((message) => message.text)).toEqual(["新的"]);
  });
});
