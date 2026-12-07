import type { Dock } from "./useDock.js";

export function FloatingBall({ open, dock }: { open: boolean; dock: Dock }) {
  return (
    <button
      type="button"
      className="cell-ball"
      data-open={open}
      data-dragging={dock.dragging}
      aria-label={open ? "对话已打开" : "打开对话"}
      aria-expanded={open}
      aria-controls="cell-panel"
      onPointerDown={dock.onPointerDown}
      onPointerMove={dock.onPointerMove}
      onPointerUp={dock.onPointerUp}
      onPointerCancel={dock.onPointerCancel}
      onClick={dock.onClick}
    >
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden>
        <path d="M21 14.5a2.5 2.5 0 0 1-2.5 2.5H8l-4.5 4V5.5A2.5 2.5 0 0 1 6 3h12.5A2.5 2.5 0 0 1 21 5.5z" />
      </svg>
    </button>
  );
}
