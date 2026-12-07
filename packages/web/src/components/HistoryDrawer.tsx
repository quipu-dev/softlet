import type { VersionState } from "../types.js";

export function HistoryDrawer({
  versions,
  busy,
  onCheckout,
  onClose
}: {
  versions: VersionState;
  busy: boolean;
  onCheckout: (seq: number) => void;
  onClose: () => void;
}) {
  const entries = [...versions.entries].reverse();

  return (
    <>
      <div className="drawer-backdrop" onClick={onClose} />
      <aside className="drawer" role="dialog" aria-label="页面历史">
        <div className="drawer-head">
          <strong className="grow">页面历史</strong>
          <span className="faint small">
            {versions.cursor + 1} / {versions.entries.length}
          </span>
          <button className="ghost icon" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>
        <div className="drawer-body">
          {entries.map((entry) => {
            const current = entry.seq === versions.cursor;
            return (
              <button
                key={entry.seq}
                className="history-item"
                data-active={current}
                disabled={busy || current}
                onClick={() => onCheckout(entry.seq)}
                title={current ? "当前版本" : `回到版本 #${entry.seq}`}
              >
                <div className="row">
                  <span className="grow">{entry.title || "（空页面）"}</span>
                  {current ? <span className="badge">当前</span> : null}
                </div>
                <div className="when">
                  #{entry.seq} · {entry.blocks} 个区块 · {entry.reason}
                </div>
              </button>
            );
          })}
        </div>
      </aside>
    </>
  );
}
