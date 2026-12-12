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
 * Where to scroll a scroll container so the header of a block the reader just
 * folded sits at its top. The header is measured after the body unmounts, in
 * the container's own coordinates: a pinned header keeps the same viewport
 * rect while folding, so a rect difference would always read zero.
 *
 * The target is clamped to the container's range; a block near the end with
 * less than a screen of content after it stops at the last reachable position.
 */
export function collapseScrollTarget(box: {
  headTop: number;
  scrollerTop: number;
  scrollTop: number;
  max: number;
}): number {
  const natural = box.headTop - box.scrollerTop + box.scrollTop;
  return Math.min(Math.max(0, natural), Math.max(0, box.max));
}
