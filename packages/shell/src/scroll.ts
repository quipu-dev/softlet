/**
 * Auto-follow follows the reader, not the stream: new output scrolls the view
 * only while the reader is already at the bottom. A reader who scrolled up owns
 * the position until they come back.
 */

export const BOTTOM_THRESHOLD = 48;

export type ScrollBox = {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
};

export function isNearBottom(box: ScrollBox, threshold = BOTTOM_THRESHOLD): boolean {
  return box.scrollHeight - box.scrollTop - box.clientHeight <= threshold;
}

/**
 * Whether the reader is still following the bottom after a scroll event.
 *
 * Being inside the near-bottom threshold is not enough: a reader who nudges the
 * view up by a few pixels while output streams is inside the threshold, and
 * following the stream would yank the view back to the bottom under them. Any
 * upward move by hand therefore ends following, however small it was — touch
 * momentum reports it in sub-pixel or one-pixel steps, so even a minimal drop
 * counts.
 *
 * A `scrollTop` drop that leaves the view at the bottom is not the reader — the
 * browser clamped it when the content shrank — so following stays on.
 */
export function movedUpByHand(box: ScrollBox, previousTop: number): boolean {
  const movedUp = box.scrollTop < previousTop;
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight <= 1;
  return movedUp && !atBottom;
}

export function followAfterScroll(box: ScrollBox, previousTop: number): boolean {
  if (!isNearBottom(box)) return false;
  return !movedUpByHand(box, previousTop);
}

/**
 * The reader took the view back by toggling a block. Following the stream would
 * undo that within a second — the block grows or shrinks, the transcript
 * scrolls to the bottom, and the row the reader just clicked is gone — so the
 * next growth must not move the view.
 *
 * The mark lives on the scroll container itself, because the follower reads it
 * at exactly the moment it would move the view, with nothing to keep in sync in
 * between. It is consumed once, and the reader's own scroll back to the bottom
 * re-arms following.
 */
const FOLLOW_HOLD = "followHold";

type HoldBox = { dataset: Record<string, string | undefined> };

export function holdFollow(scroller: HoldBox): void {
  scroller.dataset[FOLLOW_HOLD] = "1";
}

/** Read the mark and clear it: the growth it was meant to block is happening now. */
export function takeFollowHold(scroller: HoldBox): boolean {
  if (scroller.dataset[FOLLOW_HOLD] !== "1") return false;
  delete scroller.dataset[FOLLOW_HOLD];
  return true;
}

/**
 * Where to scroll a scroll container so the header the reader just toggled
 * stays under the pointer instead of being carried away by the toggle.
 *
 * What moves it is not the toggle itself — the body sits below its header, so
 * the header's offset inside the content is unchanged — but the browser: it
 * clamps `scrollTop` when a fold makes the log shorter, it compensating for the
 * inserted body (scroll anchoring) when a row opens, and a header that was
 * pinned by `position: sticky` falls back to its static offset once the block
 * closes. All of them show up as a difference between the header's viewport top
 * at the click and after the body changed; adding that difference to `scrollTop`
 * cancels it.
 *
 * The pinned case lands on the header's natural offset, which is the only
 * position that keeps it visible. The target is clamped to the container's
 * range: near the end there may be less content below than the header needs to
 * come back, and then it stops at the last reachable position.
 */
export function toggleScrollTarget(box: {
  /** The header's viewport top when the reader clicked. */
  beforeTop: number;
  /** The same header's viewport top after the body mounted or unmounted. */
  afterTop: number;
  scrollTop: number;
  max: number;
}): number {
  const drift = box.afterTop - box.beforeTop;
  return Math.min(Math.max(0, box.scrollTop + drift), Math.max(0, box.max));
}
