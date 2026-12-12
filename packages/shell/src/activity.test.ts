import { describe, expect, it } from "vitest";
import { nextBallActivity, type BallActivity } from "./activity.js";

const idle: BallActivity = { working: false, unseen: false };

describe("floating ball activity", () => {
  it("starts working without leaving a dot", () => {
    expect(nextBallActivity(idle, { working: true, looking: false })).toEqual({
      working: true,
      unseen: false
    });
  });

  it("leaves a dot when a turn ends while the chat is closed", () => {
    expect(nextBallActivity({ working: true, unseen: false }, { working: false, looking: false })).toEqual({
      working: false,
      unseen: true
    });
  });

  it("leaves no dot when the chat is being looked at as the turn ends", () => {
    expect(nextBallActivity({ working: true, unseen: false }, { working: false, looking: true })).toEqual({
      working: false,
      unseen: false
    });
  });

  it("clears the dot as soon as the chat is opened", () => {
    expect(nextBallActivity({ working: false, unseen: true }, { working: false, looking: true })).toEqual({
      working: false,
      unseen: false
    });
  });

  it("keeps an unseen dot across the next turn until the chat is opened", () => {
    const finished = nextBallActivity({ working: true, unseen: false }, { working: false, looking: false });
    expect(finished).toEqual({ working: false, unseen: true });

    const restarted = nextBallActivity(finished, { working: true, looking: false });
    expect(restarted).toEqual({ working: true, unseen: true });

    const opened = nextBallActivity(restarted, { working: true, looking: true });
    expect(opened).toEqual({ working: true, unseen: false });
  });
});
