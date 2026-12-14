import { useLayoutEffect, useRef, type RefObject } from "react";
import { toggleScrollTarget, holdFollow } from "../scroll.js";

/**
 * What a click on a block header means for the view.
 *
 * The header stays under the pointer. Toggling a block changes the transcript,
 * and the browser may move the view while it does: folding shrinks the content
 * below the header, which makes it clamp `scrollTop` when the log got shorter,
 * and expanding inserts a body, which scroll anchoring compensates for by
 * scrolling. Either shows up as a difference between the header's viewport top
 * at the click and after the body mounted or unmounted — measured in a layout
 * effect, after layout, before paint, so the reader never sees an intermediate
 * frame and the pointer never leaves the row. Folding a block that was pinned by
 * `position: sticky` lands on the header's natural offset, the only place it can
 * be shown.
 *
 * Both directions also hand the view to the reader: the block grows or shrinks
 * with the stream still arriving, and following that growth would scroll the row
 * away from the pointer a moment later.
 */
export function useCollapseAnchor(open: boolean): {
  head: RefObject<HTMLButtonElement | null>;
  take: () => void;
} {
  const head = useRef<HTMLButtonElement | null>(null);
  const clicked = useRef(false);
  /** The header's viewport top at the click, before the body changed. */
  const beforeTop = useRef<number | undefined>(undefined);

  useLayoutEffect(() => {
    if (!clicked.current) return;
    clicked.current = false;
    const before = beforeTop.current;
    beforeTop.current = undefined;
    if (before === undefined) return;
    const element = head.current;
    const scroller = element?.closest<HTMLElement>("[data-scroll]") ?? null;
    if (element === null || scroller === null || !element.isConnected) return;
    const max = scroller.scrollHeight - scroller.clientHeight;
    if (max <= 0) return;
    const target = toggleScrollTarget({
      beforeTop: before,
      afterTop: element.getBoundingClientRect().top,
      scrollTop: scroller.scrollTop,
      max
    });
    if (target !== scroller.scrollTop) scroller.scrollTop = target;
  }, [open]);

  return {
    head,
    /** The reader clicked this header: remember where, and stop following the stream. */
    take: (): void => {
      const element = head.current;
      if (element === null) return;
      const scroller = element.closest<HTMLElement>("[data-scroll]");
      if (scroller !== null) holdFollow(scroller);
      clicked.current = true;
      beforeTop.current = element.getBoundingClientRect().top;
    }
  };
}
