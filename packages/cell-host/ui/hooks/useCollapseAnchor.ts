import { useLayoutEffect, useRef, type RefObject } from "react";
import { collapseScrollTarget } from "../scroll.js";

/**
 * Keeps a folded block under the reader. Only a header the reader clicked
 * counts: a block that folds on its own (a turn ending) must not pull the view
 * away from where it was.
 *
 * The scroll happens in a layout effect, after the body has unmounted and the
 * container's range has shrunk, but before paint. The header is read at that
 * point, so the measurement is its natural offset in the scroll container
 * rather than the pinned rect it had while the body was open.
 */
export function useCollapseAnchor(open: boolean): {
  head: RefObject<HTMLButtonElement | null>;
  fold: () => void;
} {
  const head = useRef<HTMLButtonElement | null>(null);
  const clicked = useRef(false);

  useLayoutEffect(() => {
    if (!clicked.current) return;
    clicked.current = false;
    if (open) return;
    const element = head.current;
    const scroller = element?.closest<HTMLElement>("[data-scroll]") ?? null;
    if (element === null || scroller === null || !element.isConnected) return;
    const max = scroller.scrollHeight - scroller.clientHeight;
    if (max <= 0) return;
    const headRect = element.getBoundingClientRect();
    const scrollerRect = scroller.getBoundingClientRect();
    scroller.scrollTop = collapseScrollTarget({
      headTop: headRect.top,
      scrollerTop: scrollerRect.top,
      scrollTop: scroller.scrollTop,
      max
    });
  }, [open]);

  return {
    head,
    /** Marks the fold as the reader's own, right before the click folds it. */
    fold: (): void => {
      if (open) clicked.current = true;
    }
  };
}
