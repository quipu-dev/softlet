import type { HistoryEntry } from "../types.js";

export function HistoryDrawer({
  history,
  busy,
  onRestore,
  onClose
}: {
  history: HistoryEntry[];
  busy: boolean;
  onRestore: (at: string) => void;
  onClose: () => void;
}) {
  return (
    <>
      <div className="drawer-backdrop" onClick={onClose} />
      <aside className="drawer" role="dialog" aria-label="页面历史">
        <div className="drawer-head">
          <strong className="grow">页面历史</strong>
          <button className="ghost icon" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>
        <div className="drawer-body">
          {history.length === 0 ? <p className="muted small">还没有历史。每次生长都会在这里留下一个快照。</p> : null}
          {history.map((entry) => (
            <button
              key={entry.at}
              className="history-item"
              disabled={busy}
              onClick={() => onRestore(entry.at)}
              title={`恢复到 ${formatTime(entry.at)}`}
            >
              <div>{entry.title || "（空页面）"}</div>
              <div className="when">
                {formatTime(entry.at)} · {entry.blocks} 个区块 · {entry.reason}
              </div>
            </button>
          ))}
        </div>
      </aside>
    </>
  );
}

function formatTime(stamp: string): string {
  // Snapshot ids are ISO timestamps with `:` and `.` replaced by `-`.
  const iso = stamp.replace(/^([0-9]{4}-[0-9]{2}-[0-9]{2})T([0-9]{2})-([0-9]{2})-([0-9]{2})-([0-9]{3})/, "$1T$2:$3:$4.$5");
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? stamp : date.toLocaleString("zh-CN");
}
