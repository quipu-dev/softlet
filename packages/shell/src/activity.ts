/**
 * What the floating ball should advertise while the panel is closed.
 *
 * The ball is the one surface that stays on screen when the panel is not; it
 * has to answer two questions without being opened: is the agent working, and
 * did a turn finish while nobody was looking? Both are derived from host state,
 * never stored, so a reload cannot invent a completion that did not happen.
 */
export type BallActivity = {
  /** A turn is running or its answer is still arriving. */
  working: boolean;
  /** A turn finished while the chat pane was not being looked at. */
  unseen: boolean;
};

export type BallActivityInput = {
  working: boolean;
  /** The chat pane is open and on screen. */
  looking: boolean;
};

export function nextBallActivity(
  previous: BallActivity,
  { working, looking }: BallActivityInput
): BallActivity {
  return {
    working,
    // Opening the chat is "looking"; that clears the sector. A working → idle
    // edge while closed is a completion. Anything else keeps the sector lit.
    unseen: looking ? false : previous.unseen || (previous.working && !working)
  };
}
