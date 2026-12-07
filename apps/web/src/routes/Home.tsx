import { useEffect, useRef, useState } from "react";
import type { InstanceSummary } from "../types.js";

export function Home({
  instances,
  planner,
  onOpen,
  onCreate,
  onSettings
}: {
  instances: InstanceSummary[];
  planner?: { kind: string; model?: string };
  onOpen: (id: string) => void;
  onCreate: (name: string) => Promise<void>;
  onSettings: () => void;
}) {
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const filtered = instances.filter((instance) =>
    `${instance.title} ${instance.name}`.toLowerCase().includes(query.trim().toLowerCase())
  );

  async function create(raw: string) {
    const value = raw.trim();
    if (value === "" || busy) return;
    setBusy(true);
    try {
      await onCreate(value);
      setName("");
      setCreating(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="home">
      <header className="home-head">
        <h1 className="brand">Softlet</h1>
        <button className="ghost" onClick={onSettings}>
          设置
        </button>
        <input
          ref={searchRef}
          className="search"
          placeholder="搜索软件"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        {creating ? (
          <span className="row">
            <input
              autoFocus
              placeholder="给它起个名字"
              value={name}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void create(name);
                if (event.key === "Escape") setCreating(false);
              }}
            />
            <button className="primary" disabled={busy || name.trim() === ""} onClick={() => void create(name)}>
              创建
            </button>
          </span>
        ) : (
          <button className="primary" onClick={() => setCreating(true)}>
            ＋ 新建软件
          </button>
        )}
      </header>

      {instances.length === 0 ? (
        <div className="home-empty">
          <h2 style={{ margin: 0 }}>从一句话开始</h2>
          <p className="muted" style={{ margin: 0 }}>
            每个软件是一个本地文件夹。说一句话，它就会长出界面和数据。
          </p>
          <div className="samples">
            {["每天做 100 个俯卧撑", "记下每天的开销", "收集灵感碎片"].map((sample) => (
              <button key={sample} className="sample" disabled={busy} onClick={() => void create(sample)}>
                {sample}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className="home-grid">
          {filtered.map((instance) => (
            <button key={instance.id} className="card-instance" onClick={() => onOpen(instance.id)}>
              <div className="card-preview">
                {instance.blocks === 0 ? (
                  <span className="faint small">空页面</span>
                ) : (
                  <>
                    <span className="block-glyph">{instance.blocks} blocks</span>
                    <span className="block-glyph">{instance.tables} tables</span>
                    <span className="block-glyph">{instance.rows} rows</span>
                  </>
                )}
              </div>
              <div className="card-body">
                <span className="card-title">{instance.title || instance.name}</span>
                <span className="card-meta">
                  {instance.name} · {relative(instance.lastActivityAt ?? instance.updatedAt)}
                </span>
              </div>
            </button>
          ))}

          {filtered.length === 0 ? <p className="muted">没有匹配的软件。</p> : null}
        </div>
      )}

      <footer className="home-foot">
        <span>
          {planner === undefined
            ? "模型状态未知"
            : planner.kind === "ai"
              ? `模型 ${planner.model ?? "已连接"}`
              : "脚本规划器（未配置模型）"}
        </span>
        <span>{instances.length} 个软件</span>
        <span>数据在本地 instances/</span>
      </footer>
    </div>
  );
}

function relative(stamp: string | undefined): string {
  if (stamp === undefined) return "从未打开";
  const date = new Date(stamp);
  if (Number.isNaN(date.getTime())) return "未知时间";

  const minutes = Math.round((Date.now() - date.getTime()) / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} 天前`;
  return date.toLocaleDateString("zh-CN");
}
