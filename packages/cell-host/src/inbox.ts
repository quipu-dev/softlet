/**
 * A session's inbox: what a running turn has not read yet.
 *
 * Delivery writes the log first. The log is the truth — the transcript, another
 * tab and the next projection all see the message whether or not a model
 * request is in flight. The inbox only remembers which messages are *newer than
 * the history the run started from*: a sentence an interrupted turn never read
 * is already history by the next turn, so the watermark keeps it from being
 * sent a second time.
 *
 * Ownership: one inbox per session, created once by the host and handed to
 * every run of that session. It is deliberately not per-run — later producers
 * (a finished background job, a changed project file) need somewhere to wait
 * while no turn is running.
 */
import type { ImageRef } from "@softlet/planner";
import { appendRecord, type LiveSession } from "@softlet/session";

/** One message waiting for the next request. */
/**
 * What the queue is carrying: something a person said, something the host
 * rewrote, or a fact that happened. The planner marks only the first as
 * `<softlet:interjection>`; the other two carry their own tags.
 */
export type InboxKind = "steer" | "context" | "event";


export type InboxMessage = {
  /** Where it landed in the log; the watermark compares against this. */
  seq: number;
  kind: InboxKind;
  text: string;
  /** When the person said it; the live page and the log agree on this time. */
  time?: number;
  images?: ImageRef[];
  /** For a block: which one, which version, and what moved in it. */
  block?: string;
  mode?: "update" | "event";
  change?: { added: string[]; removed: string[] };
};

export type DeliverInput = {
  text: string;
  images?: ImageRef[];
  /** The turn it belongs to, recorded for the transcript and for debugging. */
  turnId: string;
};

export class SessionInbox {
  #pending: InboxMessage[] = [];

  /** How many messages are waiting; a stopped turn leaves them for the next. */
  get size(): number {
    return this.#pending.length;
  }

  /**
   * Write a steering message and queue it for the next request.
   *
   * The record is an ordinary `message/user` with a `steer` marker: it is what
   * the reader said, said in the middle of a turn. Nothing downstream has to
   * learn a new record type to show it or to replay it.
   */
  deliver(session: LiveSession, input: DeliverInput): InboxMessage {
    const images = input.images === undefined || input.images.length === 0 ? undefined : input.images;
    const record = appendRecord(session, "message/user", {
      text: input.text,
      ...(images === undefined ? {} : { images }),
      steer: true,
      turnId: input.turnId
    });
    const message: InboxMessage = {
      seq: record?.seq ?? Number.MAX_SAFE_INTEGER,
      kind: "steer",
      text: input.text,
      ...(record === undefined ? {} : { time: record.time }),
      ...(images === undefined ? {} : { images })
    };
    this.#pending.push(message);
    return message;
  }

  /**
   * Queue a block the host rewrote (an edited `AGENTS.md`, a changed tool
   * catalog). It rides the same queue as a steering message because it is the
   * same request-side question — what has the model not read yet — and because
   * order between the two is the order they were written in.
   */
  deliverContext(
    session: LiveSession,
    input: {
      block: string;
      text: string;
      digest: string;
      turnId: string;
      /** The set this block is about, kept for the next version's diff. */
      names?: string[];
      /** What moved in this block's set of names, for the transcript. */
      change?: { added: string[]; removed: string[] };
    }
  ): InboxMessage {
    const record = appendRecord(session, "message/context", {
      block: input.block,
      text: input.text,
      mode: "update",
      digest: input.digest,
      ...(input.names === undefined ? {} : { names: input.names }),
      ...(input.change === undefined ? {} : { change: input.change }),
      turnId: input.turnId
    });
    const message: InboxMessage = {
      seq: record?.seq ?? Number.MAX_SAFE_INTEGER,
      kind: "context",
      text: input.text,
      block: input.block,
      mode: "update",
      ...(input.change === undefined ? {} : { change: input.change })
    };
    this.#pending.push(message);
    return message;
  }

  /**
   * Queue a fact that happened (a finished background job). Events are not
   * versions of anything: they accumulate, and a request carrying too many
   * collapses the tail into one line.
   */
  deliverEvent(session: LiveSession, input: { block: string; text: string; turnId?: string }): InboxMessage {
    const record = appendRecord(session, "message/context", {
      block: input.block,
      text: input.text,
      mode: "event",
      ...(input.turnId === undefined ? {} : { turnId: input.turnId })
    });
    const message: InboxMessage = {
      seq: record?.seq ?? Number.MAX_SAFE_INTEGER,
      kind: "event",
      text: input.text,
      block: input.block,
      mode: "event"
    };
    this.#pending.push(message);
    return message;
  }

  /**
   * Everything this run has not seen, consumed once.
   *
   * `afterSeq` is the last record the run's history covered. A pending message
   * at or below it is already part of that history, so it is dropped instead of
   * being injected twice. Every pending message is consumed either way: a
   * request that fails and retries must not replay the queue.
   */
  drain(afterSeq: number): InboxMessage[] {
    const fresh = this.#pending.filter((message) => message.seq > afterSeq);
    this.#pending = [];
    return fresh;
  }
}

/** What a run needs from the inbox; the host owns the implementation. */
export type InboxReader = {
  drain: (afterSeq: number) => Array<{ kind: InboxKind; text: string; images?: ImageRef[] }>;
};
