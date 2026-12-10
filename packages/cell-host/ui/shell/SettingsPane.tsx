import { useEffect, useMemo, useState } from "react";
import type {
  Catalog,
  CatalogModel,
  CatalogProvider,
  Config,
  Defaults,
  ModelProfile,
  ModelTestResult,
  ReasoningEffort,
  ReasoningMode,
  ThinkingLevel
} from "../api.js";

type Theme = "dark" | "light";
type Notice = { text: string; tone: "muted" | "ok" | "warn" };

const REASONING_LABELS: Record<ReasoningMode, string> = {
  auto: "自动",
  on: "开启",
  off: "关闭"
};

const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  low: "低",
  medium: "中",
  high: "高",
  max: "最高"
};

const SOURCE_LABELS: Record<Config["modelSource"], string> = {
  cell: "本 cell 固定",
  machine: "跟随本机默认",
  code: "代码默认（官方端点）"
};

function keySourceLabel(source: "env" | "file" | "none"): string {
  return source === "env" ? "环境变量" : source === "file" ? "credentials.env" : "未找到";
}

export function SettingsPane({
  config,
  catalog,
  theme,
  onTheme,
  onSave,
  onFollowDefault,
  onSaveDefaults,
  onSavePort,
  onTest,
  onRestart,
  onReloadSystem,
  runningJobs
}: {
  config?: Config;
  catalog?: Catalog;
  theme: Theme;
  onTheme: (theme: Theme) => void;
  onSave: (profile: ModelProfile) => Promise<ModelProfile>;
  onFollowDefault: () => Promise<ModelProfile>;
  onSaveDefaults: (defaults: Defaults) => Promise<void>;
  onSavePort: (port: number) => Promise<number>;
  onTest: (profile: ModelProfile) => Promise<ModelTestResult>;
  onRestart: () => Promise<void>;
  /** Running background tasks that a restart would end. */
  runningJobs?: number;
  onReloadSystem: () => Promise<{ changed: boolean }>;
}) {
  const [draft, setDraft] = useState<ModelProfile | undefined>(config?.profile);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [savingPort, setSavingPort] = useState(false);
  const [portDraft, setPortDraft] = useState("");
  const [notice, setNotice] = useState<Notice | undefined>(undefined);
  const [testedModels, setTestedModels] = useState<string[]>([]);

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

  const providers = catalog?.providers ?? [];
  const activeProvider = draft === undefined ? undefined : providers.find((entry) => entry.id === draft.provider);
  const activeModel = activeProvider?.models.find((entry) => entry.id === draft?.model);
  const supportsReasoning = activeModel?.reasoning !== false;

  const modelOptions = useMemo(() => {
    const fromCatalog = activeProvider?.models.map((entry) => entry.id) ?? [];
    return Array.from(new Set([...fromCatalog, ...testedModels]));
  }, [activeProvider, testedModels]);

  const update = (patch: Partial<ModelProfile>): void => {
    setDraft((current) => (current === undefined ? current : { ...current, ...patch }));
    setDirty(true);
    setNotice(undefined);
  };

  /** Apply a catalog model's metadata; the profile stays editable afterwards. */
  const modelPatch = (provider: CatalogProvider, model: CatalogModel): Partial<ModelProfile> => ({
    provider: provider.id,
    baseURL: provider.baseURL,
    apiKeyEnv: provider.apiKeyEnv,
    model: model.id,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxOutputTokens,
    inputModalities: model.inputModalities ?? ["text", "image"],
    ...(model.reasoning === false
      ? { reasoning: "auto", reasoningEffort: undefined }
      : {})
  });

  const chooseProvider = (id: string): void => {
    const provider = providers.find((entry) => entry.id === id);
    if (provider === undefined) {
      update({ provider: id });
      return;
    }
    const model = provider.models.find((entry) => entry.id === draft?.model) ?? provider.models[0];
    update(model === undefined ? { provider: id, baseURL: provider.baseURL, apiKeyEnv: provider.apiKeyEnv } : modelPatch(provider, model));
  };

  const chooseModel = (id: string): void => {
    const model = activeProvider?.models.find((entry) => entry.id === id);
    if (activeProvider !== undefined && model !== undefined) {
      update(modelPatch(activeProvider, model));
      return;
    }
    update({ model: id });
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
      if (result.models.length > 0) setTestedModels(result.models);
      setNotice(
        result.ok
          ? {
              text:
                result.models.length === 0
                  ? `连接正常${result.latencyMs === undefined ? "" : `（${result.latencyMs}ms）`}；端点未返回模型列表`
                  : `连接正常${result.latencyMs === undefined ? "" : `（${result.latencyMs}ms）`}`,
              tone: "ok"
            }
          : {
              text:
                result.error === "no_api_key"
                  ? `缺少密钥${result.keyName === undefined ? "" : ` ${result.keyName}`}`
                  : `连接失败：${result.error ?? "未知错误"}`,
              tone: "warn"
            }
      );
    } catch (error) {
      setNotice({ text: `连接失败：${messageOf(error)}`, tone: "warn" });
    } finally {
      setTesting(false);
    }
  };

  const followDefault = async (): Promise<void> => {
    if (!window.confirm("恢复跟随本机默认？本 cell 的固定模型会被删除。")) return;
    setNotice({ text: "恢复中…", tone: "muted" });
    try {
      const next = await onFollowDefault();
      setDraft(next);
      setDirty(false);
      setNotice({ text: "已恢复跟随本机默认", tone: "ok" });
    } catch (error) {
      setNotice({ text: messageOf(error), tone: "warn" });
    }
  };

  const setAsDefault = async (): Promise<void> => {
    if (draft === undefined) return;
    if (activeProvider === undefined || activeModel === undefined) {
      setNotice({ text: "只有 models.json 里的服务/模型能设为本机默认", tone: "warn" });
      return;
    }
    const thinkingLevel: ThinkingLevel =
      draft.reasoning === "off" ? "off" : draft.reasoningEffort ?? "auto";
    if (!window.confirm("把这组服务/模型/思考强度设为本机默认？会影响所有未固定的 cell。")) return;
    setNotice({ text: "写入本机默认…", tone: "muted" });
    try {
      await onSaveDefaults({ provider: draft.provider, model: draft.model, thinkingLevel });
      setNotice({ text: "已设为本机默认", tone: "ok" });
    } catch (error) {
      setNotice({ text: messageOf(error), tone: "warn" });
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
  const defaults = config?.defaults;
  const keyStale =
    profile?.apiKeyEnv !== undefined &&
    config?.key.name !== undefined &&
    profile.apiKeyEnv !== config.key.name;
  return (
    <div className="cell-settings">
      <div className="cell-settings-body">
        <section className="cell-section">
          <h2>模型</h2>
          {profile === undefined ? (
            <p className="cell-note">读取配置…</p>
          ) : (
            <>
              {config?.error === undefined ? null : (
                <p className="cell-note cell-note-warn">模型不可用：{config.error}</p>
              )}

              <p className="cell-note" data-tone={config?.modelSource === "code" ? "warn" : undefined}>
                {config === undefined ? "" : SOURCE_LABELS[config.modelSource]}
                {defaults === undefined
                  ? "；没有本机默认，使用代码默认"
                  : `；本机默认：${defaults.provider} / ${defaults.model}${
                      defaults.thinkingLevel === undefined ? "" : ` / ${defaults.thinkingLevel}`
                    }`}
              </p>

              <label className="cell-field">
                <span>服务</span>
                <select
                  aria-label="服务"
                  value={profile.provider}
                  onChange={(event) => chooseProvider(event.target.value)}
                >
                  {providers.map((provider) => (
                    <option key={provider.id} value={provider.id}>
                      {provider.name ?? provider.id}
                      {provider.key.status === "missing" ? "（缺密钥）" : ""}
                    </option>
                  ))}
                  {providers.some((provider) => provider.id === profile.provider) ? null : (
                    <option value={profile.provider}>{profile.provider}（自定义）</option>
                  )}
                </select>
                {providers.length === 0 ? (
                  <span className="cell-note">
                    没有读到 models.json；可在高级参数里手填地址和密钥变量名。
                  </span>
                ) : null}
                {catalog?.error === undefined ? null : (
                  <span className="cell-note cell-note-warn">模型目录：{catalog.error}</span>
                )}
              </label>

              <label className="cell-field">
                <span>模型</span>
                <input
                  aria-label="模型"
                  list="cell-model-options"
                  maxLength={128}
                  placeholder="deepseek-flash"
                  value={profile.model}
                  onChange={(event) => chooseModel(event.target.value)}
                />
                <datalist id="cell-model-options">
                  {modelOptions.map((id) => (
                    <option key={id} value={id} />
                  ))}
                </datalist>
              </label>

              <p className={config?.key.status === "missing" ? "cell-note cell-note-warn" : "cell-note"}>
                {config?.key.status === "configured"
                  ? `密钥 ${config.key.name ?? ""} · ${keySourceLabel(config.key.source)} · 已配置`
                  : config?.key.message ?? "缺少密钥；写入 ~/.config/softlet/credentials.env"}
                {keyStale ? "（保存后按新的变量名解析）" : ""}
              </p>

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
                      disabled={!supportsReasoning}
                      onClick={() =>
                        update({
                          reasoning: value,
                          ...(value === "off" ? { reasoningEffort: undefined } : {})
                        })
                      }
                    >
                      {REASONING_LABELS[value]}
                    </button>
                  ))}
                </div>
                {supportsReasoning ? null : <span className="cell-note">这个模型声明不支持思考。</span>}
              </div>

              {supportsReasoning && profile.reasoning !== "off" ? (
                <label className="cell-field">
                  <span>思考强度</span>
                  <select
                    aria-label="思考强度"
                    value={profile.reasoningEffort ?? ""}
                    onChange={(event) =>
                      update({
                        reasoningEffort:
                          event.target.value === ""
                            ? undefined
                            : (event.target.value as ReasoningEffort)
                      })
                    }
                  >
                    <option value="">默认</option>
                    {(Object.keys(EFFORT_LABELS) as ReasoningEffort[]).map((value) => (
                      <option key={value} value={value}>
                        {EFFORT_LABELS[value]}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}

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
                  <span>密钥变量名</span>
                  <input
                    aria-label="密钥变量名"
                    placeholder="TENCENT_TOKENHUB_API_KEY"
                    value={profile.apiKeyEnv ?? ""}
                    onChange={(event) =>
                      update({ apiKeyEnv: event.target.value === "" ? undefined : event.target.value })
                    }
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

              <div className="cell-inline-actions">
                <button type="button" className="cell-button" onClick={() => void followDefault()}>
                  恢复跟随本机
                </button>
                <button type="button" className="cell-button" onClick={() => void setAsDefault()}>
                  设为本机默认…
                </button>
              </div>
              <p className="cell-note">
                本机默认只写服务/模型/思考强度；地址与密钥变量以 models.json 为准。
              </p>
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
          <p className="cell-note">
            启动器重建产物并自己起下一代；完成后浮层顶部会提示刷新。
            {runningJobs !== undefined && runningJobs > 0
              ? ` 重启会结束 ${runningJobs} 个正在运行的后台任务。`
              : ""}
          </p>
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
