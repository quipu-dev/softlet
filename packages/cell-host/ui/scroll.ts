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
