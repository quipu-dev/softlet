import type { ReactNode } from "react";
import { useCollapseAnchor } from "../hooks/useCollapseAnchor.js";

/**
 * One process row: icon, title, one-line summary, meta, chevron. The body only
 * mounts while open, so collapsing a row never loses the scroll position.
 */
export function Row(props: {
  icon: ReactNode;
  title: string;
  summary?: string;
  meta?: string;
  open?: boolean;
  expandable?: boolean;
  onToggle?: () => void;
  tone?: "think" | "tool";
  status?: "running" | "ok" | "failed";
  children?: ReactNode;
}) {
  const { icon, title, summary, meta, open = false, expandable = false, onToggle, tone, status, children } = props;
  const anchor = useCollapseAnchor(open);
  return (
    <div className="row" data-tone={tone} data-status={status} data-open={open || undefined}>
      <button
        type="button"
        ref={anchor.head}
        className="row-head"
        aria-expanded={expandable ? open : undefined}
        onClick={() => {
          if (!expandable) return;
          anchor.take();
          onToggle?.();
        }}
      >
        <span className="row-icon" data-tone={tone} data-status={status}>
          {icon}
        </span>
        <span className="row-title">{title}</span>
        {summary === undefined || summary === "" ? null : (
          <>
            <span className="row-sep" aria-hidden>
              ·
            </span>
            <span className="row-summary">{summary}</span>
          </>
        )}
        {meta === undefined ? null : <span className="row-meta">{meta}</span>}
        {expandable ? (
          <span className="row-chevron" data-open={open || undefined}>
            ⌄
          </span>
        ) : null}
      </button>
      {expandable && open ? <div className="row-body">{children}</div> : null}
    </div>
  );
}
