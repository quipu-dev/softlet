import type { HostStatus } from "../host-status.js";
import type { Dock } from "./useDock.js";

const LABEL: Record<HostStatus["phase"], string> = {
  live: "打开对话",
  restarting: "打开对话（正在重启）",
  offline: "打开对话（连接断开）",
  stale: "打开对话（界面已更新）"
};

export function FloatingBall({
  open,
  dock,
  status
}: {
  open: boolean;
  dock: Dock;
  status: HostStatus;
}) {
  return (
    <button
      type="button"
      className="cell-ball"
      data-open={open}
      data-dragging={dock.dragging}
      data-status={status.phase}
      aria-label={open ? "关闭对话" : LABEL[status.phase]}
      title={status.text ?? (open ? "关闭对话" : LABEL[status.phase])}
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
