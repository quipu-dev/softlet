import { useState } from "react";
import type { InstanceSummary } from "../types.js";

export function QuickPane({
  instances,
  currentId,
  busy,
  onOpen,
  onCreate,
  onHome,
  onSettings
}: {
  instances: InstanceSummary[];
  currentId?: string;
  busy: boolean;
  onOpen: (id: string) => void;
  onCreate: (name: string) => void;
  onHome: () => void;
  onSettings: () => void;
}) {
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");

  return (
    <div className="quick">
      {instances.length > 0 ? <div className="faint small">切换软件</div> : null}

      {instances.map((instance) => (
        <button
          key={instance.id}
          className="quick-item"
          data-active={instance.id === currentId}
          onClick={() => onOpen(instance.id)}
        >
          <span className="grow">{instance.title || instance.name}</span>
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
