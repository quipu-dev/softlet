import { describe, expect, it } from "vitest";
import { toggleScrollTarget, holdFollow, isNearBottom, takeFollowHold } from "./scroll.js";

describe("isNearBottom", () => {
  it("is true at the bottom and within the threshold", () => {
    expect(isNearBottom({ scrollTop: 600, scrollHeight: 1000, clientHeight: 400 })).toBe(true);
    expect(isNearBottom({ scrollTop: 560, scrollHeight: 1000, clientHeight: 400 })).toBe(true);
  });

  it("is false once the reader is above the threshold", () => {
    expect(isNearBottom({ scrollTop: 551, scrollHeight: 1000, clientHeight: 400 })).toBe(false);
    expect(isNearBottom({ scrollTop: 0, scrollHeight: 1000, clientHeight: 400 })).toBe(false);
  });

  it("treats content shorter than the viewport as pinned", () => {
    expect(isNearBottom({ scrollTop: 0, scrollHeight: 200, clientHeight: 400 })).toBe(true);
  });
});

describe("follow hold", () => {
  it("starts clear and survives until the growth it was meant to block", () => {
    const box = { dataset: {} as Record<string, string | undefined> };
    expect(takeFollowHold(box)).toBe(false);
    holdFollow(box);
    expect(takeFollowHold(box)).toBe(true);
    // Consumed once: a second growth is the follower's business again.
    expect(takeFollowHold(box)).toBe(false);
  });
});

describe("toggleScrollTarget", () => {
  it("leaves the scroll alone when the header did not move", () => {
    // The body sits below the header, so a toggle in the middle of a long log
    // changes nothing above it: the row stays exactly under the pointer.
    expect(toggleScrollTarget({ beforeTop: 311, afterTop: 311, scrollTop: 420, max: 2426 })).toBe(420);
  });

  it("undoes the browser's scroll anchoring when an opened body pushes the header up", () => {
    // Opening inserted a body below the header; anchoring compensated by
    // scrolling, which carried the header up out from under the pointer.
    expect(toggleScrollTarget({ beforeTop: 711, afterTop: 539, scrollTop: 7919, max: 9000 })).toBe(7747);
  });

  it("brings a pinned header back to the top it was pinned at", () => {
    // The reader scrolled deep into a long body, so the header was held at the
    // scrollport top by `position: sticky`. Once folded it falls back to its
    // natural offset — far above the viewport — and only scrolling there keeps
    // it on screen, which is where the pointer is.
    expect(toggleScrollTarget({ beforeTop: 8, afterTop: -2402, scrollTop: 2426, max: 2426 })).toBe(16);
  });

  it("cancels the browser's clamp when the shorter log pulls the header down", () => {
    expect(toggleScrollTarget({ beforeTop: 300, afterTop: 400, scrollTop: 500, max: 700 })).toBe(600);
  });

  it("settles as close as the content allows when there is no room", () => {
    // No room left to scroll into, so the header stops at the last reachable
    // position instead of returning to its old place.
    expect(toggleScrollTarget({ beforeTop: 300, afterTop: 400, scrollTop: 500, max: 500 })).toBe(500);
  });

  it("does not scroll above the start", () => {
    expect(toggleScrollTarget({ beforeTop: 40, afterTop: 24, scrollTop: 0, max: 400 })).toBe(0);
  });

  it("never scrolls past the last reachable position", () => {
    expect(toggleScrollTarget({ beforeTop: 40, afterTop: 80, scrollTop: 480, max: 500 })).toBe(500);
  });

  it("stays put when nothing scrolls", () => {
    expect(toggleScrollTarget({ beforeTop: 20, afterTop: 20, scrollTop: 0, max: 0 })).toBe(0);
  });
});
