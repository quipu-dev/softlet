import { useLayoutEffect, useRef } from "react";
import type { CSSProperties, MouseEvent, ReactNode } from "react";
import type { HostStatus } from "./host-status.js";

export type ShellTab = "chat" | "sessions" | "jobs" | "settings";

const TABS: { id: ShellTab; label: string }[] = [
  { id: "chat", label: "对话" },
  { id: "sessions", label: "会话" },
  { id: "jobs", label: "任务" },
  { id: "settings", label: "设置" }
];

export function Overlay({
  open,
  tab,
  onTab,
  onClose,
  style,
  status,
  onStatusAction,
  chat,
  sessions,
  jobs,
  jobsRunning,
  settings,
  usage
}: {
  open: boolean;
  tab: ShellTab;
  onTab: (tab: ShellTab) => void;
  onClose: () => void;
  style: CSSProperties;
  status: HostStatus;
  onStatusAction: () => void;
  chat: ReactNode;
  sessions: ReactNode;
  jobs: ReactNode;
  /** Drives the tab badge; changes do not remount the pane. */
  jobsRunning: number;
  settings: ReactNode;
  /** The panel footer: always visible, independent of the active tab. */
  usage: ReactNode;
}) {
  // The ball opens the panel on pointerup, and a touch browser still has a
  // click to deliver; if the panel covers the finger, that click lands on
  // whatever is now under it — the close button, often — and the panel shuts
  // itself. So the first click after opening is swallowed, unless something
  // inside the panel was pressed first (then it is a real click).
  //
  // Time alone cannot decide this: a real press inside the panel a moment
  // before opening looks exactly like the ghost, so the guard is disarmed by a
  // press that arrives *after* the panel opened, not by elapsed time.
  const openedAt = useRef(0);
  const freshUntil = useRef(0);
  useLayoutEffect(() => {
    if (!open) return;
    const now = performance.now();
    openedAt.current = now;
    freshUntil.current = now + 1500;
  }, [open]);

  const swallowFresh = (event: MouseEvent<HTMLElement>): void => {
    if (performance.now() >= freshUntil.current) return;
    event.preventDefault();
    event.stopPropagation();
    // A press still follows on the click path, so only the click ends the guard.
    if (event.type === "click") freshUntil.current = 0;
  };

  return (
    <aside
      id="cell-panel"
      className="cell-panel"
      hidden={!open}
      style={style}
      role="dialog"
      aria-modal="false"
      aria-label="对话与设置"
      onMouseDownCapture={swallowFresh}
      onClickCapture={swallowFresh}
      onPointerDownCapture={() => {
        // A press that starts inside the panel is a real one; the ghost click
        // is never preceded by a pointerdown (its touch began on the ball).
        if (performance.now() - openedAt.current > 40) freshUntil.current = 0;
      }}
    >
      <div className="cell-panel-head">
        <div className="cell-tabs" role="tablist" aria-label="浮层页面">
          {TABS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              role="tab"
              id={`cell-tab-${entry.id}`}
              className="cell-tab"
              data-active={tab === entry.id}
              aria-selected={tab === entry.id}
              aria-controls={`cell-pane-${entry.id}`}
              aria-label={
                entry.id === "jobs"
                  ? `后台任务${jobsRunning > 0 ? `，${jobsRunning} 个进行中` : ""}`
                  : undefined
              }
              onClick={() => onTab(entry.id)}
            >
              {entry.label}
              {entry.id === "jobs" && jobsRunning > 0 ? (
                <span className="cell-tab-count" aria-hidden>
                  {jobsRunning > 9 ? "9+" : jobsRunning}
                </span>
              ) : null}
            </button>
          ))}
        </div>
        <button type="button" className="cell-close" onClick={onClose} aria-label="关闭">
          ×
        </button>
      </div>

      {status.text === undefined ? null : (
        <div className="cell-stale" data-phase={status.phase} role="status">
          <span>{status.text}</span>
          {status.action === undefined ? null : (
            <button type="button" className="cell-button" onClick={onStatusAction}>
              {status.action === "reload" ? "刷新" : "更新"}
            </button>
          )}
        </div>
      )}

      <div className="cell-panel-body">
        <section
          id="cell-pane-chat"
          role="tabpanel"
          aria-labelledby="cell-tab-chat"
          className="cell-pane"
          hidden={tab !== "chat"}
        >
          {chat}
        </section>
        <section
          id="cell-pane-sessions"
          role="tabpanel"
          aria-labelledby="cell-tab-sessions"
          className="cell-pane"
          hidden={tab !== "sessions"}
        >
          {sessions}
        </section>
        <section
          id="cell-pane-jobs"
          role="tabpanel"
          aria-labelledby="cell-tab-jobs"
          className="cell-pane"
          hidden={tab !== "jobs"}
        >
          {jobs}
        </section>
        <section
          id="cell-pane-settings"
          role="tabpanel"
          aria-labelledby="cell-tab-settings"
          className="cell-pane"
          hidden={tab !== "settings"}
        >
          {settings}
        </section>
      </div>

      {usage}
    </aside>
  );
}
