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
  runningJobs = 0,
  contextText = "—"
}: {
  open: boolean;
  dock: Dock;
  status: HostStatus;
  /** A turn is running; the upper-left sector breathes. */
  working?: boolean;
  /** A turn finished while the chat was closed; the lower-right sector lights. */
  unseen?: boolean;
  /** Background jobs still running; the lower-left sector is binary. */
  runningJobs?: number;
  /** Context reading for the centre; host trouble replaces it with an icon. */
  contextText?: string;
}) {
  const host = status.phase !== "live";
  const compact = contextText.length > 4;
  const hints = [
    working ? "正在工作" : "",
    unseen ? "有新内容未查看" : "",
    runningJobs > 0 ? `${runningJobs} 个后台任务运行中` : "",
    !host && contextText !== "—" ? `上下文 ${contextText}` : ""
  ].filter((hint) => hint !== "");
  const base = status.text ?? (open ? "关闭对话" : LABEL[status.phase]);
  const label = hints.length === 0 ? base : `${base}（${hints.join("，")}）`;

  return (
    <button
      type="button"
      className="cell-ball"
      data-open={open}
      data-dragging={dock.dragging}
      data-status={status.phase}
      data-working={working}
      data-unseen={unseen}
      aria-label={label}
      title={label}
      aria-expanded={open}
      aria-controls="cell-panel"
      onPointerDown={dock.onPointerDown}
      onPointerMove={dock.onPointerMove}
      onPointerUp={dock.onPointerUp}
      onPointerCancel={dock.onPointerCancel}
      onClick={dock.onClick}
    >
      <svg className="cell-ball-ring" viewBox="0 0 100 100" aria-hidden>
        <circle className="cell-ball-base" cx="50" cy="50" r="47" pathLength={100} />
        {working ? <circle className="cell-ball-sector work" cx="50" cy="50" r="47" pathLength={100} /> : null}
        {host ? (
          <circle
            className={`cell-ball-sector host${status.phase === "restarting" ? " pulse" : ""}`}
            cx="50"
            cy="50"
            r="47"
            pathLength={100}
          />
        ) : null}
        {unseen ? <circle className="cell-ball-sector unread" cx="50" cy="50" r="47" pathLength={100} /> : null}
        {runningJobs > 0 ? <circle className="cell-ball-sector jobs" cx="50" cy="50" r="47" pathLength={100} /> : null}
      </svg>
      <span className={`cell-ball-readout${host ? " host" : ""}${!host && compact ? " compact" : ""}`}>
        {host ? <HostGlyph phase={status.phase} /> : contextText}
      </span>
    </button>
  );
}

/** The centre icon for each host-trouble phase; healthy turns show a number. */
function HostGlyph({ phase }: { phase: HostStatus["phase"] }) {
  if (phase === "restarting") {
    return (
      <svg className="cell-ball-icon" viewBox="0 0 24 24" aria-hidden>
        <path d="M12 3.5v8" />
        <path d="M7.6 6.4a7.2 7.2 0 1 0 8.8 0" />
      </svg>
    );
  }
  if (phase === "offline") {
    return (
      <svg className="cell-ball-icon" viewBox="0 0 24 24" aria-hidden>
        <path d="M10 13.5 8.1 15.4a3.9 3.9 0 0 1-5.5-5.5l1.9-1.9" />
        <path d="M14 10.5l1.9-1.9a3.9 3.9 0 0 1 5.5 5.5l-1.9 1.9" />
        <path d="M4 4l16 16" />
      </svg>
    );
  }
  if (phase === "stale") {
    return (
      <svg className="cell-ball-icon" viewBox="0 0 24 24" aria-hidden>
        <path d="M20.5 12a8.5 8.5 0 1 1-2.5-6" />
        <path d="M20.5 3.5V10H14" />
      </svg>
    );
  }
  return null;
}
