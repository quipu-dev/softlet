import { useState } from "react";
import type { InstanceSummary } from "../types.js";

export function QuickPane({
  instances,
  currentId,
  currentTitle,
  busy,
  canUndo,
  canRedo,
  onOpen,
  onCreate,
  onHistory,
  onUndo,
  onRedo,
  onHome,
  onSettings
}: {
  instances: InstanceSummary[];
  currentId?: string;
  currentTitle?: string;
  busy: boolean;
  canUndo: boolean;
  canRedo: boolean;
  onOpen: (id: string) => void;
  onCreate: (name: string) => void;
  onHistory: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onHome: () => void;
  onSettings: () => void;
}) {
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");

  return (
    <div className="quick">
      <div className="quick-current">
        <div className="faint small">当前软件</div>
        <div className="quick-title">{currentTitle ?? "未命名"}</div>
        <div className="row">
          <button className="ghost" onClick={onHistory}>
            历史
          </button>
          <button className="ghost" disabled={!canUndo || busy} onClick={onUndo}>
            撤销
          </button>
          <button className="ghost" disabled={!canRedo || busy} onClick={onRedo}>
            重做
          </button>
        </div>
      </div>
      <div className="quick-sep" />

      {instances.length > 0 ? <div className="faint small">切换软件</div> : null}

      {instances.map((instance) => (
        <button
          key={instance.id}
          className="quick-item"
          data-active={instance.id === currentId}
          onClick={() => onOpen(instance.id)}
        >
          <span className="grow quick-item-text">
            <span>{instance.title || instance.name}</span>
            {instance.title !== instance.name ? (
              <span className="faint small">{instance.name}</span>
            ) : null}
          </span>
          <span className="faint small">{instance.rows} 条</span>
        </button>
      ))}

      {creating ? (
        <div className="row">
          <input
            autoFocus
            className="grow"
            placeholder="给它起个名字"
            value={name}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && name.trim() !== "") {
                onCreate(name.trim());
                setName("");
                setCreating(false);
              }
              if (event.key === "Escape") setCreating(false);
            }}
          />
          <button
            className="primary"
            disabled={busy || name.trim() === ""}
            onClick={() => {
              onCreate(name.trim());
              setName("");
              setCreating(false);
            }}
          >
            建
          </button>
        </div>
      ) : (
        <button className="quick-item" onClick={() => setCreating(true)}>
          ＋ 新建软件
        </button>
      )}

      <div className="quick-sep" />
      <button className="quick-item" onClick={onHome}>
        ⌂ 主页
      </button>
      <button className="quick-item" onClick={onSettings}>
        ⚙ 设置
      </button>
    </div>
  );
}
