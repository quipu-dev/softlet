import { useEffect, useState } from "react";
import type {
  Config,
  ModelProfile,
  ModelTestResult,
  ReasoningMode
} from "../api.js";

type Theme = "dark" | "light";
type Notice = { text: string; tone: "muted" | "ok" | "warn" };

const REASONING_LABELS: Record<ReasoningMode, string> = {
  auto: "自动",
  on: "开启",
  off: "关闭"
};

export function SettingsPane({
  config,
  theme,
  onTheme,
  onSave,
  onSavePort,
  onTest,
  onRestart,
  onReloadSystem
}: {
  config?: Config;
  theme: Theme;
  onTheme: (theme: Theme) => void;
  onSave: (profile: ModelProfile) => Promise<ModelProfile>;
  onSavePort: (port: number) => Promise<number>;
  onTest: (profile: ModelProfile) => Promise<ModelTestResult>;
  onRestart: () => Promise<void>;
  onReloadSystem: () => Promise<{ changed: boolean }>;
}) {
  const [draft, setDraft] = useState<ModelProfile | undefined>(config?.profile);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [savingPort, setSavingPort] = useState(false);
  const [portDraft, setPortDraft] = useState("");
  const [notice, setNotice] = useState<Notice | undefined>(undefined);
  const [models, setModels] = useState<string[]>([]);

  useEffect(() => {
    if (config === undefined) return;
    setDraft((current) => (dirty ? current : config.profile));
    // `dirty` is intentionally not a dependency: a config refresh must not
    // overwrite an unsaved edit, but saving should move the draft forward.
  }, [config]);

  useEffect(() => {
    const current = config?.port ?? config?.actualPort;
    if (current !== undefined) setPortDraft(String(current));
  }, [config?.port, config?.actualPort]);

  // A finished operation is news, not a permanent label: a stale "已保存" from
  // five minutes ago reads as if it just happened.
  useEffect(() => {
    if (notice === undefined || notice.tone === "muted") return;
    const timer = setTimeout(() => setNotice(undefined), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  const update = (patch: Partial<ModelProfile>): void => {
    setDraft((current) => (current === undefined ? current : { ...current, ...patch }));
    setDirty(true);
    setNotice(undefined);
  };

  const save = async (): Promise<void> => {
    if (draft === undefined || saving) return;
    setSaving(true);
    setNotice({ text: "保存中…", tone: "muted" });
    try {
      const next = await onSave(draft);
      setDraft(next);
      setDirty(false);
      setNotice({ text: "已保存，下一轮生效", tone: "ok" });
    } catch (error) {
      setNotice({ text: messageOf(error), tone: "warn" });
    } finally {
      setSaving(false);
    }
  };

  const test = async (): Promise<void> => {
    if (draft === undefined || testing) return;
    setTesting(true);
    setNotice({ text: "测试连接中…", tone: "muted" });
    try {
      const result = await onTest(draft);
      if (result.models.length > 0) setModels(result.models);
      setNotice(
        result.ok
          ? {
              text: `连接正常${result.latencyMs === undefined ? "" : `（${result.latencyMs}ms）`}`,
              tone: "ok"
            }
          : {
              text: `连接失败：${result.error === "no_api_key" ? "未配置密钥" : result.error ?? "未知错误"}`,
              tone: "warn"
            }
      );
    } catch (error) {
      setNotice({ text: `连接失败：${messageOf(error)}`, tone: "warn" });
    } finally {
      setTesting(false);
    }
  };

  // The restart itself is host state, not settings state: the shell owns the
  // "restarting" phase and turns it into a reload prompt when a new process
  // answers. This pane only reports a request that could not be sent.
  const restart = async (): Promise<void> => {
    try {
      await onRestart();
    } catch (error) {
      setNotice({ text: messageOf(error), tone: "warn" });
    }
  };

  const reloadSystem = async (): Promise<void> => {
    setNotice({ text: "重读项目指令中…", tone: "muted" });
    try {
      const result = await onReloadSystem();
      setNotice({
        text: result.changed ? "已重读，下一轮生效（这一轮会重读整段历史）" : "项目指令没有变化",
        tone: result.changed ? "ok" : "muted"
      });
    } catch (error) {
      setNotice({ text: messageOf(error), tone: "warn" });
    }
  };

  const savePort = async (): Promise<void> => {
    if (savingPort) return;
    setSavingPort(true);
    setNotice({ text: "保存端口中…", tone: "muted" });
    try {
      const port = await onSavePort(Number(portDraft));
      setPortDraft(String(port));
      setNotice({ text: `已保存端口 ${port}，重启后生效`, tone: "ok" });
    } catch (error) {
      setNotice({ text: messageOf(error), tone: "warn" });
    } finally {
      setSavingPort(false);
    }
  };

  const portChanged = Number(portDraft) !== config?.port;

  const profile = draft;
  /** Omitted means the runtime assumes images work; the switch shows that. */
  const acceptsImages = profile?.inputModalities?.includes("image") ?? true;
  return (
    <div className="cell-settings">
      <div className="cell-settings-body">
        <section className="cell-section">
          <h2>模型</h2>
          {profile === undefined ? (
            <p className="cell-note">读取配置…</p>
          ) : (
            <>
              <label className="cell-field">
                <input
                  aria-label="模型"
                  list="cell-model-options"
                  maxLength={128}
                  placeholder="deepseek-flash"
                  value={profile.model}
                  onChange={(event) => update({ model: event.target.value })}
                />
                <datalist id="cell-model-options">
                  {models.map((id) => (
                    <option key={id} value={id} />
                  ))}
                </datalist>
              </label>

              <div className="cell-field">
                <span>思考</span>
                <div className="cell-segmented" role="radiogroup" aria-label="思考模式">
                  {(Object.keys(REASONING_LABELS) as ReasoningMode[]).map((value) => (
                    <button
                      key={value}
                      type="button"
                      role="radio"
                      aria-checked={profile.reasoning === value}
                      data-active={profile.reasoning === value}
                      onClick={() => update({ reasoning: value })}
                    >
                      {REASONING_LABELS[value]}
                    </button>
                  ))}
                </div>
              </div>

              {/* A route that cannot see images must say so: otherwise the
                  picture is sent anyway and the model claims it never arrived. */}
              <div className="cell-field">
                <span>图片输入</span>
                <div className="cell-segmented" role="radiogroup" aria-label="图片输入">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={!acceptsImages}
                    data-active={!acceptsImages}
                    onClick={() => update({ inputModalities: ["text"] })}
                  >
                    只收文字
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={acceptsImages}
                    data-active={acceptsImages}
                    onClick={() => update({ inputModalities: ["text", "image"] })}
                  >
                    接收图片
                  </button>
                </div>
                <p className="cell-note">
                  {acceptsImages
                    ? "图片原样发给模型。若它其实看不见图，会当成没收到。"
                    : "图片会被替换成一句占位说明再发给模型，模型能如实回答看不到。"}
                </p>
              </div>

              <details className="cell-advanced">
                <summary>高级参数</summary>
                <label className="cell-field">
                  <span>接口地址</span>
                  <input
                    aria-label="接口地址"
                    type="url"
                    value={profile.baseURL}
                    onChange={(event) => update({ baseURL: event.target.value })}
                  />
                </label>
                <label className="cell-field">
                  <span>温度</span>
                  <input
                    aria-label="Temperature"
                    type="number"
                    min={0}
                    max={2}
                    step={0.1}
                    placeholder="默认"
                    value={profile.temperature ?? ""}
                    onChange={(event) =>
                      update({
                        temperature:
                          event.target.value === "" ? undefined : Number(event.target.value)
                      })
                    }
                  />
                </label>
                <label className="cell-field">
                  <span>最大输出 tokens</span>
                  <input
                    aria-label="最大输出 tokens"
                    type="number"
                    min={1}
                    max={65536}
                    step={1}
                    placeholder="默认"
                    value={profile.maxOutputTokens ?? ""}
                    onChange={(event) =>
                      update({
                        maxOutputTokens:
                          event.target.value === "" ? undefined : Number(event.target.value)
                      })
                    }
                  />
                </label>
                <label className="cell-field">
                  <span>上下文窗口 tokens</span>
                  <input
                    aria-label="上下文窗口 tokens"
                    type="number"
                    min={1}
                    step={1000}
                    placeholder="未知"
                    value={profile.contextWindow ?? ""}
                    onChange={(event) =>
                      update({
                        contextWindow:
                          event.target.value === "" ? undefined : Number(event.target.value)
                      })
                    }
                  />
                </label>
                <p className="cell-note">服务商不报告上下文容量，填了底栏才显示占用率。</p>
              </details>

              {config?.key === "missing" ? (
                <p className="cell-note cell-note-warn">未配置密钥，保存后仍无法对话。</p>
              ) : null}
            </>
          )}
        </section>

        <section className="cell-section">
          <h2>外观</h2>
          <div className="cell-segmented" role="radiogroup" aria-label="主题">
            <button
              type="button"
              role="radio"
              aria-checked={theme === "dark"}
              data-active={theme === "dark"}
              onClick={() => onTheme("dark")}
            >
              深色
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={theme === "light"}
              data-active={theme === "light"}
              onClick={() => onTheme("light")}
            >
              浅色
            </button>
          </div>
        </section>

        <section className="cell-section">
          <h2>运行</h2>
          <label className="cell-field">
            <span>启动端口</span>
            <input
              aria-label="启动端口"
              type="number"
              min={1}
              max={65535}
              step={1}
              placeholder="自动"
              value={portDraft}
              onChange={(event) => setPortDraft(event.target.value)}
            />
          </label>
          <p className="cell-note">
            {config?.actualPort === undefined ? "" : `当前运行在 ${config.actualPort}；`}保存后重启生效。
          </p>
          <button
            type="button"
            className="cell-button"
            onClick={() => void savePort()}
            disabled={savingPort || !portChanged || Number(portDraft) < 1}
          >
            保存端口
          </button>
        </section>

        <section className="cell-section">
          <h2>项目指令</h2>
          <p className="cell-note">
            {config?.system?.frozenAt === undefined
              ? "本会话还没有固定提示词；下一轮开始时固定。"
              : `本会话沿用开始时固定的 AGENTS.md（${new Date(config.system.frozenAt).toISOString().slice(0, 16).replace("T", " ")} UTC）。`}
            {config?.system?.stale === true ? " 磁盘上的 AGENTS.md 已经改动。" : ""}
          </p>
          <button type="button" className="cell-button" onClick={() => void reloadSystem()}>
            重读项目指令
          </button>
          <p className="cell-note">替换本会话的提示词快照；下一轮会重读整段历史，缓存失效一次。</p>
        </section>

        <section className="cell-section">
          <h2>重启</h2>
          <button type="button" className="cell-button" onClick={() => void restart()}>
            重启并重建
          </button>
          <p className="cell-note">启动器重建产物并自己起下一代；完成后浮层顶部会提示刷新。</p>
        </section>
      </div>

      <footer className="cell-settings-actions">
        <button
          type="button"
          className="cell-button cell-button-primary"
          onClick={() => void save()}
          disabled={profile === undefined || saving || !dirty}
        >
          保存
        </button>
        <button
          type="button"
          className="cell-button"
          onClick={() => void test()}
          disabled={profile === undefined || testing}
        >
          测试连接
        </button>
        <span className="cell-status" data-tone={notice?.tone ?? "muted"} aria-live="polite">
          {notice?.text ?? ""}
        </span>
      </footer>
    </div>
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
