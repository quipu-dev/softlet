import type { CSSProperties, ReactNode } from "react";
import type { HostStatus } from "../host-status.js";

export type ShellTab = "chat" | "sessions" | "settings";

const TABS: { id: ShellTab; label: string }[] = [
  { id: "chat", label: "对话" },
  { id: "sessions", label: "会话" },
  { id: "settings", label: "设置" }
];

export function Overlay({
  open,
  tab,
  onTab,
  onClose,
  style,
  status,
  onReload,
  chat,
  sessions,
  settings,
  usage
}: {
  open: boolean;
  tab: ShellTab;
  onTab: (tab: ShellTab) => void;
  onClose: () => void;
  style: CSSProperties;
  status: HostStatus;
  onReload: () => void;
  chat: ReactNode;
  sessions: ReactNode;
  settings: ReactNode;
  /** The panel footer: always visible, independent of the active tab. */
  usage: ReactNode;
}) {
  return (
    <aside
      id="cell-panel"
      className="cell-panel"
      hidden={!open}
      style={style}
      role="dialog"
      aria-modal="false"
      aria-label="对话与设置"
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
              onClick={() => onTab(entry.id)}
            >
              {entry.label}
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
          {status.action === "reload" ? (
            <button type="button" className="cell-button" onClick={onReload}>
              刷新
            </button>
          ) : null}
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
