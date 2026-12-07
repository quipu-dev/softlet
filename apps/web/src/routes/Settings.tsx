import { useEffect, useState } from "react";
import { api } from "../api.js";
import { readTheme, writeTheme, type ThemeMode } from "../theme.js";
import type { AppSettings, InstanceSummary, TrashEntry } from "../types.js";

type Section = "general" | "instances" | "model" | "data" | "appearance" | "about";

const SECTIONS: { id: Section; label: string }[] = [
  { id: "general", label: "通用" },
  { id: "instances", label: "实例" },
  { id: "model", label: "模型" },
  { id: "data", label: "数据与存储" },
  { id: "appearance", label: "外观" },
  { id: "about", label: "关于" }
];

export function Settings({
  onBack,
  onOpen,
  onChanged
}: {
  onBack: () => void;
  onOpen: (id: string) => void;
  onChanged: () => void;
}) {
  const [section, setSection] = useState<Section>("instances");
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [instances, setInstances] = useState<InstanceSummary[]>([]);
  const [trash, setTrash] = useState<TrashEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [theme, setTheme] = useState<ThemeMode>(readTheme);
  const [details, setDetails] = useState(() => localStorage.getItem("softlet.detail") === "1");
  const [startup, setStartup] = useState(() => localStorage.getItem("softlet.startup") ?? "home");

  async function reload() {
    try {
      const [nextSettings, nextInstances, nextTrash] = await Promise.all([
        api.settings(),
        api.instances(),
        api.trash()
      ]);
      setSettings(nextSettings);
      setInstances(nextInstances.instances);
      setTrash(nextTrash.entries);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  useEffect(() => {
    void reload();
  }, []);

  async function rename() {
    if (renaming === null || renaming.name.trim() === "") return;
    setBusy(true);
    try {
      await api.renameInstance(renaming.id, renaming.name.trim());
      setRenaming(null);
      await reload();
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function remove(instance: InstanceSummary) {
    if (!window.confirm(`删除「${instance.title || instance.name}」？目录会移入 .trash，可手动找回。`)) return;
    setBusy(true);
    try {
      await api.deleteInstance(instance.id);
      await reload();
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function exportInstance(instance: InstanceSummary) {
    setBusy(true);
    try {
      const blob = await api.exportInstance(instance.id);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${instance.id}.softlet.json`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function importBundle(file: File) {
    setBusy(true);
    try {
      const bundle: unknown = JSON.parse(await file.text());
      const { instance } = await api.importInstance(bundle);
      await reload();
      onChanged();
      onOpen(instance.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="settings">
      <nav className="settings-nav">
        <h2>设置</h2>
        {SECTIONS.map((entry) => (
          <button
            key={entry.id}
            className="nav-item"
            data-active={section === entry.id}
            onClick={() => setSection(entry.id)}
          >
            {entry.label}
          </button>
        ))}
      </nav>

      <div className="settings-body">
        <div className="settings-head">
          <button className="ghost" onClick={onBack}>
            ← 返回
          </button>
          <h1>{SECTIONS.find((entry) => entry.id === section)?.label}</h1>
        </div>

        {error !== null ? <p className="error-text">{error}</p> : null}

        {section === "general" ? (
          <div className="section">
            <div className="setting-row">
              <div className="label">
                启动时打开
                <div className="desc">决定打开 Softlet 时先看到什么。</div>
              </div>
              <div className="control">
                <select
                  value={startup}
                  onChange={(event) => {
                    const value = event.target.value;
                    setStartup(value);
                    localStorage.setItem("softlet.startup", value);
                  }}
                >
                  <option value="home">主页</option>
                  <option value="last">上次打开的软件</option>
                </select>
              </div>
            </div>
            <div className="setting-row">
              <div className="label">
                显示执行细节
                <div className="desc">展开思考过程与工具调用卡片；默认只显示对话正文。</div>
              </div>
              <div className="control">
                <input
                  type="checkbox"
                  checked={details}
                  onChange={(event) => {
                    setDetails(event.target.checked);
                    localStorage.setItem("softlet.detail", event.target.checked ? "1" : "0");
                  }}
                />
              </div>
            </div>
            <div className="setting-row">
              <div className="label">快捷键</div>
              <div className="control">
                <span className="muted small">⌘K 快捷切换 · ⌘, 设置 · Esc 关闭浮层</span>
              </div>
            </div>
          </div>
        ) : null}

        {section === "instances" ? (
          <div className="section">
            <div className="row">
              <button
                className="primary"
                disabled={busy}
                onClick={() => {
                  const name = window.prompt("新软件的名字");
                  if (name !== null && name.trim() !== "") {
                    void api.createInstance(name.trim()).then(async ({ instance }) => {
                      await reload();
                      onChanged();
                      onOpen(instance.id);
                    });
                  }
                }}
              >
                ＋ 新建
              </button>
              <label className="ghost" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: "7px 12px", cursor: "pointer" }}>
                导入 bundle
                <input
                  type="file"
                  accept="application/json,.json"
                  style={{ display: "none" }}
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (file !== undefined) void importBundle(file);
                    event.target.value = "";
                  }}
                />
              </label>
            </div>

            <table className="instance-table">
              <thead>
                <tr>
                  <th>软件</th>
                  <th>页面</th>
                  <th>数据</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {instances.map((instance) => (
                  <tr key={instance.id}>
                    <td>
                      {renaming?.id === instance.id ? (
                        <input
                          autoFocus
                          value={renaming.name}
                          onChange={(event) => setRenaming({ id: instance.id, name: event.target.value })}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") void rename();
                            if (event.key === "Escape") setRenaming(null);
                          }}
                          onBlur={() => void rename()}
                        />
                      ) : (
                        <>
                          <div>{instance.name}</div>
                          <div className="faint small mono">{instance.id}</div>
                        </>
                      )}
                    </td>
                    <td className="small muted">
                      {instance.blocks} 区块 · {instance.title}
                    </td>
                    <td className="small muted">
                      {instance.tables} 表 · {instance.rows} 行
                    </td>
                    <td>
                      <div className="row-actions">
                        <button className="ghost" onClick={() => onOpen(instance.id)}>
                          打开
                        </button>
                        <button className="ghost" onClick={() => setRenaming({ id: instance.id, name: instance.name })}>
                          重命名
                        </button>
                        <button className="ghost" disabled={busy} onClick={() => void exportInstance(instance)}>
                          导出
                        </button>
                        <button className="ghost danger" disabled={busy} onClick={() => void remove(instance)}>
                          删除
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {instances.length === 0 ? <p className="muted">还没有软件。</p> : null}
          </div>
        ) : null}

        {section === "model" ? (
          <div className="section">
            <div className="setting-row">
              <div className="label">当前规划器</div>
              <div className="control">
                <span className="mono small">
                  {settings?.planner.kind === "ai" ? settings.planner.model : "脚本规划器"}
                </span>
              </div>
            </div>
            <div className="setting-row">
              <div className="label">
                密钥来源
                <div className="desc">环境变量优先，其次是 &lt;home&gt;/.config/softlet/credentials.env（600）。</div>
              </div>
              <div className="control">
                <span className="mono small">{settings?.planner.source ?? "未配置"}</span>
              </div>
            </div>
            <div className="setting-row">
              <div className="label">连通性</div>
              <div className="control">
                <button className="ghost" onClick={() => void reload()}>
                  重新检查
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {section === "data" ? (
          <div className="section">
            <div className="setting-row">
              <div className="label">存储根目录</div>
              <div className="control">
                <span className="mono small">{settings?.home ?? "…"}</span>
              </div>
            </div>
            <div className="setting-row">
              <div className="label">软件数量</div>
              <div className="control">
                <span className="small">{instances.length}</span>
              </div>
            </div>
            <div className="setting-row">
              <div className="label">
                回收站
                <div className="desc">删除的软件目录会移动到 .trash；可以恢复，也可以彻底删除。</div>
              </div>
              <div className="control">
                <span className="mono small">{trash.length} 个</span>
              </div>
            </div>

            {trash.length > 0 ? (
              <table className="instance-table">
                <thead>
                  <tr>
                    <th>已删除的软件</th>
                    <th>删除时间</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {trash.map((entry) => (
                    <tr key={entry.name}>
                      <td>
                        <div>{entry.meta.name}</div>
                        <div className="faint small mono">{entry.name}</div>
                      </td>
                      <td className="small muted">{new Date(entry.meta.updatedAt).toLocaleString("zh-CN")}</td>
                      <td>
                        <div className="row-actions">
                          <button
                            className="ghost"
                            disabled={busy}
                            onClick={() => {
                              void api
                                .restoreTrash(entry.name)
                                .then(async ({ instance }) => {
                                  await reload();
                                  onChanged();
                                  onOpen(instance.id);
                                })
                                .catch((cause: unknown) =>
                                  setError(cause instanceof Error ? cause.message : String(cause))
                                );
                            }}
                          >
                            恢复
                          </button>
                          <button
                            className="ghost"
                            disabled={busy}
                            onClick={() => {
                              if (
                                !window.confirm(
                                  `彻底删除「${entry.meta.name}」？目录会被直接删掉，无法恢复。`
                                )
                              ) {
                                return;
                              }
                              void api
                                .purgeTrash(entry.name)
                                .then(reload)
                                .catch((cause: unknown) =>
                                  setError(cause instanceof Error ? cause.message : String(cause))
                                );
                            }}
                          >
                            彻底删除
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="muted small">回收站是空的。</p>
            )}
          </div>
        ) : null}

        {section === "appearance" ? (
          <div className="section">
            <div className="setting-row">
              <div className="label">主题</div>
              <div className="control">
                <select
                  value={theme}
                  onChange={(event) => {
                    const value = event.target.value as ThemeMode;
                    setTheme(value);
                    writeTheme(value);
                  }}
                >
                  <option value="system">跟随系统</option>
                  <option value="light">浅色</option>
                  <option value="dark">暗色</option>
                </select>
              </div>
            </div>
            <div className="setting-row">
              <div className="label">悬浮球</div>
              <div className="control">
                <button
                  className="ghost"
                  onClick={() => {
                    localStorage.removeItem("softlet.ball.v1");
                    window.location.reload();
                  }}
                >
                  重置位置
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {section === "about" ? (
          <div className="section">
            <div className="setting-row">
              <div className="label">版本</div>
              <div className="control">
                <span className="mono small">
                  {Object.entries(settings?.versions ?? {})
                    .map(([name, version]) => `${name} ${version}`)
                    .join(" · ")}
                </span>
              </div>
            </div>
            <div className="setting-row">
              <div className="label">诊断信息</div>
              <div className="control">
                <button
                  className="ghost"
                  onClick={() => {
                    const text = JSON.stringify({ settings, instances: instances.map((i) => i.id) }, null, 2);
                    void navigator.clipboard.writeText(text);
                  }}
                >
                  复制
                </button>
              </div>
            </div>
            <div className="setting-row">
              <div className="label">
                内核
                <div className="desc">agentic-kernel 0.9.0 的 core 已收编进仓库，见 packages/kernel/PROVENANCE.md。</div>
              </div>
              <div className="control">
                <span className="mono small">vendor-free</span>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
