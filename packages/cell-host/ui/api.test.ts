import { afterEach, describe, expect, it, vi } from "vitest";
import { attachImage, steerChat, streamChat } from "./api.js";

/** A fetch whose socket never settles: the shape of a dropped TCP connection. */
function stubHangingFetch(): void {
  vi.stubGlobal("fetch", (_url: string, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    })
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("requests that hold UI state give up", () => {
  it("a steer that never answers stops holding its outbox entry", async () => {
    stubHangingFetch();
    await expect(steerChat("hi", undefined, undefined, 20)).rejects.toThrow();
  });

  it("an upload that never answers stops holding the composer", async () => {
    stubHangingFetch();
    await expect(attachImage(new Blob(["x"]), "a.png", 20)).rejects.toThrow();
  });

  it("a chat stream that goes silent ends instead of hanging the clock", async () => {
    vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"type":"text","text":"hi"}\n\n'));
          init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
        }
      });
      return Promise.resolve(new Response(stream, { status: 200 }));
    });
    const events: string[] = [];
    await expect(
      streamChat("hi", (event) => events.push(event.type), new AbortController().signal, undefined, undefined, 30)
    ).rejects.toThrow(/连接空闲/);
    expect(events).toEqual(["text"]);
  });

  it("chunks on the wire — data or keepalive — keep a slow turn alive", async () => {
    vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
          for (let index = 0; index < 3; index += 1) {
            await new Promise((done) => setTimeout(done, 15));
            controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
          }
          await new Promise((done) => setTimeout(done, 15));
          controller.close();
        }
      });
      return Promise.resolve(new Response(stream, { status: 200 }));
    });
    await expect(
      streamChat("hi", () => undefined, new AbortController().signal, undefined, undefined, 40)
    ).resolves.toBeUndefined();
  });

  it("a caller abort is still an abort, not reported as silence", async () => {
    stubHangingFetch();
    const controller = new AbortController();
    const pending = streamChat("hi", () => undefined, controller.signal, undefined, undefined, 5_000);
    controller.abort();
    const error = (await pending.catch((caught: unknown) => caught)) as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).not.toMatch(/连接空闲/);
  });
});
