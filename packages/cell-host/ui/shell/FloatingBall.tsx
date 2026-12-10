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
  status,
  working = false,
  unseen = false,
  runningJobs = 0
}: {
  open: boolean;
  dock: Dock;
  status: HostStatus;
  /** A turn is running: animate the ball so a closed panel still shows it. */
  working?: boolean;
  /** A turn finished while the chat was closed: mark it with a green dot. */
  unseen?: boolean;
  /** Background jobs still running; shown as a count on the ball. */
  runningJobs?: number;
}) {
  const jobHint = runningJobs > 0 ? `（${runningJobs} 个后台任务运行中）` : "";
  const activity = working ? "正在工作" : unseen ? "已完成，有新内容" : "";
  const base = status.text ?? (open ? "关闭对话" : LABEL[status.phase]);
  return (
    <button
      type="button"
      className="cell-ball"
      data-open={open}
      data-dragging={dock.dragging}
      data-status={status.phase}
      data-working={working}
      data-unseen={unseen}
      aria-label={`${base}${activity ? `（${activity}）` : ""}${jobHint}`}
      title={`${base}${activity ? `（${activity}）` : ""}`}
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
      {unseen ? <span className="cell-ball-unseen" aria-hidden /> : null}
      {runningJobs > 0 ? (
        <span className="cell-ball-jobs" aria-hidden>
          {runningJobs > 9 ? "9+" : runningJobs}
        </span>
      ) : null}
    </button>
  );
}
