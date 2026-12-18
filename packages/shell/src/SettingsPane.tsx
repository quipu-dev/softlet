import { useEffect, useMemo, useRef, useState } from "react";
import type {
  Catalog,
  CatalogModel,
  CatalogProvider,
  Config,
  Defaults,
  ModelProfile,
  ReasoningEffort,
  Theme,
  ThinkingLevel
} from "./types.js";

type Notice = { text: string; tone: "muted" | "ok" | "warn" };
/** The thing each section writes into; the heading says which, not what for. */
type Scope = "cell" | "machine" | "host";

/**
 * The form's in-progress edits survive an in-place update: the shell remounts
 * on a hot update, and a draft that disappears under the reader is lost input.
 * sessionStorage keeps it per tab; a clean form stores nothing.
 */
const DRAFT_KEY = "cell.settings.draft";
const PORT_KEY = "cell.settings.port";
type StoredDraft = { profile?: ModelProfile; touched: boolean };
type StoredPort = { value: string; edited: boolean };

function readStored<T>(key: string, fallback: T): T {
  try {
    const raw = sessionStorage.getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeStored(key: string, value: unknown): void {
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // private mode: the draft still holds for this page
  }
}

/**
 * One axis for thinking, in the same vocabulary `settings.json` accepts.
 *
 * Two controls (a mode and an effort, plus a "default" that meant a third
 * thing) used to describe one value; the profile folds into these six stops and
 * `on` never stands alone (ADR-AR9DRZFD).
 */
const THINKING_STOPS: { id: ThinkingLevel; label: string }[] = [
  { id: "auto", label: "自动" },
  { id: "off", label: "关闭" },
  { id: "low", label: "低" },
  { id: "medium", label: "中" },
  { id: "high", label: "高" },
  { id: "max", label: "最高" }
];

function thinkingStopOf(profile: ModelProfile | undefined): ThinkingLevel {
  if (profile === undefined) return "auto";
  if (profile.reasoning === "off") return "off";
  // `on` without an effort means "the provider decides", which is auto.
  if (profile.reasoning === "on" && profile.reasoningEffort !== undefined) return profile.reasoningEffort;
  return "auto";
}

function thinkingStopLabel(stop: ThinkingLevel | undefined): string {
  return THINKING_STOPS.find((entry) => entry.id === stop)?.label ?? "自动";
}

function thinkingPatch(stop: ThinkingLevel): Partial<ModelProfile> {
  if (stop === "off") return { reasoning: "off", reasoningEffort: undefined };
  if (stop === "auto") return { reasoning: "auto", reasoningEffort: undefined };
  return { reasoning: "on", reasoningEffort: stop as ReasoningEffort };
}

/** A profile as a comparable string, so "dirty" is a value, not an event. */
const PROFILE_FIELDS = [
  "provider",
  "baseURL",
  "apiKeyEnv",
  "sessionHeader",
  "model",
  "reasoning",
  "reasoningEffort",
  "temperature",
  "maxOutputTokens",
  "contextWindow",
  "inputModalities"
] as const;

function profileKey(profile: ModelProfile | undefined): string {
  if (profile === undefined) return "";
  return JSON.stringify(PROFILE_FIELDS.map((field) => profile[field] ?? null));
}

function keySourceLabel(source: "env" | "file" | "none"): string {
  return source === "env" ? "环境变量" : source === "file" ? "credentials.env" : "未找到";
}

/**
 * The settings tab: four scopes, each with its own commit.
 *
 * The old page flattened five different owners (this cell's pin, the machine
 * default, the browser's theme, this session's prompt, the host process) into
 * one column with a single footer that only committed the first of them. A
 * scope answers "which file does this write, and who else does it affect",
 * which is the one thing the controls cannot say about themselves; the topics
 * inside them are already labelled by their own fields (ADR-AR9DRZFD).
 */
export function SettingsPane({
  config,
  catalog,
  theme,
  onTheme,
  onSave,
  onFollowDefault,
  onSaveDefaults,
  onSavePort,
  onSaveMaxFailures,
  onApply,
  onRestart,
  autoUpdate,
  onAutoUpdate
}: {
  config?: Config;
  catalog?: Catalog;
  theme: Theme;
  onTheme: (theme: Theme) => void;
  onSave: (profile: ModelProfile) => Promise<ModelProfile>;
  onFollowDefault: () => Promise<ModelProfile>;
  onSaveDefaults: (defaults: Defaults) => Promise<void>;
  onSavePort: (port: number) => Promise<number>;
  onSaveMaxFailures: (maxFailures: number | "off") => Promise<number | "off">;
  onApply: () => Promise<{ ok: boolean; revision?: number; log?: string }>;
  /** Ask the launcher for a new process; interrupts every session and continues none. */
  onRestart: () => Promise<{ ok: boolean; restarting?: boolean; interrupted?: number }>;
  /** Whether a rebuilt page swaps itself in without waiting for a click. */
  autoUpdate: boolean;
  onAutoUpdate: (value: boolean) => void;
}) {
  const [restored] = useState<StoredDraft>(() => readStored<StoredDraft>(DRAFT_KEY, { touched: false }));
  const [draft, setDraft] = useState<ModelProfile | undefined>(
    restored.touched ? restored.profile : config?.profile
  );
  /** The reader has typed since the last commit; a config refresh must not wipe it. */
  const [touched, setTouched] = useState(restored.touched);
  const [saving, setSaving] = useState(false);
  const [savingHost, setSavingHost] = useState(false);
  const [failureMode, setFailureMode] = useState<"on" | "off">("on");
  const [failureCount, setFailureCount] = useState("4");
  const [failureEdited, setFailureEdited] = useState(false);
  const [applying, setApplying] = useState(false);
  const draftRef = useRef<ModelProfile | undefined>(undefined);
  draftRef.current = draft;
  const [restoredPort] = useState<StoredPort>(() =>
    readStored<StoredPort>(PORT_KEY, { value: "", edited: false })
  );
  const [portDraft, setPortDraft] = useState(restoredPort.value);
  const [portEdited, setPortEdited] = useState(restoredPort.edited);
  const [notices, setNotices] = useState<Partial<Record<Scope, Notice>>>({});
  /** A destructive action asks in place, twice, instead of a native dialog. */
  const [confirming, setConfirming] = useState<"default" | "follow" | "restart" | undefined>(undefined);
  const [restarting, setRestarting] = useState(false);

  const note = (scope: Scope, notice: Notice | undefined): void => {
    setNotices((current) => ({ ...current, [scope]: notice }));
  };

  useEffect(() => {
    if (config === undefined || touched) return;
    setDraft(config.profile);
  }, [config, touched]);

  useEffect(() => {
    writeStored(DRAFT_KEY, touched && draft !== undefined ? { profile: draft, touched: true } : { touched: false });
  }, [draft, touched]);

  useEffect(() => {
    const current = config?.port ?? config?.actualPort;
    if (current === undefined || portEdited) return;
    setPortDraft(String(current));
  }, [config?.port, config?.actualPort, portEdited]);

  useEffect(() => {
    writeStored(PORT_KEY, { value: portDraft, edited: portEdited });
  }, [portDraft, portEdited]);

  useEffect(() => {
    if (config === undefined || failureEdited) return;
    const setting = config.maxFailures ?? 4;
    if (setting === "off") {
      setFailureMode("off");
      setFailureCount("4");
    } else {
      setFailureMode("on");
      setFailureCount(String(setting));
    }
  }, [config?.maxFailures, failureEdited]);

  // A notice stays until the reader's next action in that scope. A timer that
  // erases the outcome of a click is an invisible state change, not feedback.

  const providers = catalog?.providers ?? [];
  const activeProvider = draft === undefined ? undefined : providers.find((entry) => entry.id === draft.provider);
  const activeModel = activeProvider?.models.find((entry) => entry.id === draft?.model);
  const supportsReasoning = activeModel?.reasoning !== false;

  const modelOptions = useMemo(
    () => activeProvider?.models.map((entry) => entry.id) ?? [],
    [activeProvider]
  );

  const update = (patch: Partial<ModelProfile>): void => {
    setDraft((current) => (current === undefined ? current : { ...current, ...patch }));
    setTouched(true);
    note("cell", undefined);
  };

  /** Apply a catalog model's metadata; the profile stays editable afterwards. */
  const modelPatch = (provider: CatalogProvider, model: CatalogModel): Partial<ModelProfile> => ({
    provider: provider.id,
    baseURL: provider.baseURL,
    apiKeyEnv: provider.apiKeyEnv,
    sessionHeader: provider.sessionHeader,
    model: model.id,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxOutputTokens,
    inputModalities: model.inputModalities ?? ["text", "image"],
    ...(model.reasoning === false
      ? { reasoning: "auto" as const, reasoningEffort: undefined }
      : {})
  });

  const chooseProvider = (id: string): void => {
    const provider = providers.find((entry) => entry.id === id);
    if (provider === undefined) {
      update({ provider: id });
      return;
    }
    const model = provider.models.find((entry) => entry.id === draft?.model) ?? provider.models[0];
    update(
      model === undefined
        ? {
            provider: id,
            baseURL: provider.baseURL,
            apiKeyEnv: provider.apiKeyEnv,
            sessionHeader: provider.sessionHeader
          }
        : modelPatch(provider, model)
    );
  };

  const chooseModel = (id: string): void => {
    const model = activeProvider?.models.find((entry) => entry.id === id);
    if (activeProvider !== undefined && model !== undefined) {
      update(modelPatch(activeProvider, model));
      return;
    }
    update({ model: id });
  };

  const dirty = touched && profileKey(draft) !== profileKey(config?.profile);

  const save = async (): Promise<void> => {
    if (draft === undefined || saving) return;
    const submitted = draft;
    setSaving(true);
    note("cell", { text: "保存中…", tone: "muted" });
    try {
      const next = await onSave(submitted);
      const unchanged = profileKey(draftRef.current ?? submitted) === profileKey(submitted);
      if (unchanged) {
        setDraft(next);
        setTouched(false);
      }
      note("cell", {
        text: unchanged ? "已保存，下一轮生效" : "已保存提交时的设置；你后来改的内容还保留着",
        tone: unchanged ? "ok" : "warn"
      });
    } catch (error) {
      note("cell", { text: messageOf(error), tone: "warn" });
    } finally {
      setSaving(false);
    }
  };

  const discard = (): void => {
    setDraft(config?.profile);
    setTouched(false);
    note("cell", undefined);
  };

  const followDefault = async (): Promise<void> => {
    setConfirming(undefined);
    note("machine", { text: "恢复中…", tone: "muted" });
    try {
      const next = await onFollowDefault();
      setDraft(next);
      setTouched(false);
      note("machine", undefined);
      note("cell", { text: "已恢复跟随本机默认", tone: "ok" });
    } catch (error) {
      note("machine", { text: messageOf(error), tone: "warn" });
    }
  };

  const setAsDefault = async (): Promise<void> => {
    if (draft === undefined || activeProvider === undefined || activeModel === undefined) return;
    setConfirming(undefined);
    note("machine", { text: "写入本机默认…", tone: "muted" });
    try {
      await onSaveDefaults({
        provider: draft.provider,
        model: draft.model,
        thinkingLevel: thinkingStopOf(draft)
      });
      note("machine", { text: "已设为本机默认", tone: "ok" });
    } catch (error) {
      note("machine", { text: messageOf(error), tone: "warn" });
    }
  };

  // Hot replacement: rebuild, swap the serving generation, and let the page
  // stay as it is. The reload prompt arrives through the host status once the
  // revision moves; refreshing the page remains the reader's explicit choice.
  const apply = async (): Promise<void> => {
    if (applying) return;
    setApplying(true);
    note("host", { text: "正在重建并热替换…", tone: "muted" });
    try {
      const result = await onApply();
      if (!result.ok) {
        const tail = result.log === undefined || result.log === "" ? "" : `：${result.log.slice(-200)}`;
        note("host", { text: `重建失败，旧版本继续服务${tail}`, tone: "warn" });
      } else {
        note("host", {
          text: `已热替换；${autoUpdate ? "界面即将就地更新" : "界面可就地更新，点击顶部「更新」"}`,
          tone: "ok"
        });
      }
    } catch (error) {
      note("host", { text: messageOf(error), tone: "warn" });
    } finally {
      setApplying(false);
    }
  };

  // A new process, not a hot swap: the launcher restarts the entry (exit 75),
  // every running turn is interrupted without automatic continuation, and the
  // page learns about it from the boot id changing.
  const restart = async (): Promise<void> => {
    if (restarting) return;
    setConfirming(undefined);
    setRestarting(true);
    note("host", { text: "正在重启进程…", tone: "muted" });
    try {
      await onRestart();
      note("host", { text: "已请求重启；新进程回来后刷新这一页", tone: "ok" });
    } catch (error) {
      note("host", { text: messageOf(error), tone: "warn" });
    } finally {
      setRestarting(false);
    }
  };

  const savedFailures = config?.maxFailures ?? 4;
  const failureNumber = Number(failureCount);
  const failureValid =
    failureMode === "off" || (Number.isInteger(failureNumber) && failureNumber >= 1);
  const failureSetting: number | "off" = failureMode === "off" ? "off" : failureNumber;
  const failureChanged = failureValid && failureSetting !== savedFailures;

  const portNumber = Number(portDraft);
  const portValid = Number.isInteger(portNumber) && portNumber >= 1 && portNumber <= 65535;
  const portChanged = portValid && portNumber !== config?.port;
  const hostValid = portValid && failureValid;
  const hostChanged = portChanged || failureChanged;

  const saveHost = async (): Promise<void> => {
    if (savingHost || !hostValid || !hostChanged) return;
    setSavingHost(true);
    note("host", { text: "保存中…", tone: "muted" });
    try {
      const saved: string[] = [];
      if (portChanged) {
        const port = await onSavePort(portNumber);
        setPortDraft(String(port));
        setPortEdited(false);
        saved.push(`端口 ${port}`);
      }
      if (failureChanged) {
        const next = await onSaveMaxFailures(failureSetting);
        setFailureMode(next === "off" ? "off" : "on");
        if (next !== "off") setFailureCount(String(next));
        setFailureEdited(false);
        saved.push(next === "off" ? "失败上限已关闭" : `失败上限 ${next}`);
      }
      note("host", { text: `已保存${saved.join("、")}`, tone: "ok" });
    } catch (error) {
      note("host", { text: messageOf(error), tone: "warn" });
    } finally {
      setSavingHost(false);
    }
  };

  const hostHint: Notice =
    confirming === "restart"
      ? { text: "确认重启？所有会话会被打断，不会自动续跑，回合可手动继续。", tone: "warn" }
      : (notices.host ??
        (!portValid
          ? { text: "端口要是 1…65535 的整数。", tone: "warn" }
          : !failureValid
            ? { text: "失败上限要是正整数。", tone: "warn" }
            : hostChanged
              ? { text: "保存后端口立即切换，失败上限下一轮生效。", tone: "muted" }
              : { text: "热替换只换代码，不打断会话；重启换新进程，打断所有会话且不自动续跑。", tone: "muted" }));

  const profile = draft;
  const defaults = config?.defaults;
  /** Where a deleted pin would fall to — shown at the moment it matters. */
  const fallback =
    defaults === undefined
      ? "官方端点"
      : `本机默认（${defaults.provider} 的 ${defaults.model}，思考 ${thinkingStopLabel(defaults.thinkingLevel)}）`;
  /** Omitted means the runtime assumes images work; the switch shows that. */
  const acceptsImages = profile?.inputModalities?.includes("image") ?? true;
  const keyStale =
    profile?.apiKeyEnv !== undefined &&
    config?.key.name !== undefined &&
    profile.apiKeyEnv !== config.key.name;

  const source = config?.modelSource;
  const stop = thinkingStopOf(profile);
  const catalogDrift =
    activeProvider !== undefined && profile !== undefined
      ? [
          ...(profile.baseURL === activeProvider.baseURL ? [] : [{ field: "接口地址", value: activeProvider.baseURL, patch: { baseURL: activeProvider.baseURL } }]),
          ...(profile.apiKeyEnv === activeProvider.apiKeyEnv
            ? []
            : [{ field: "密钥变量名", value: activeProvider.apiKeyEnv, patch: { apiKeyEnv: activeProvider.apiKeyEnv } }]),
          ...(profile.sessionHeader === activeProvider.sessionHeader
            ? []
            : [{
                field: "会话请求头",
                value: activeProvider.sessionHeader ?? "（无）",
                patch: { sessionHeader: activeProvider.sessionHeader }
              }])
        ]
      : [];

  return (
    <div className="cell-settings">
      <div className="cell-settings-body">
        <section className="cell-scope">
          <h2 className="cell-scope-head">
            <span className="cell-scope-name">本 cell</span>
            <span className="cell-scope-file">config.json</span>
            {dirty ? <span className="cell-scope-dirty">未保存</span> : null}
          </h2>

          {profile === undefined ? (
            <p className="cell-note">读取配置…</p>
          ) : (
            <>
              {config?.error === undefined ? null : (
                <p className="cell-note cell-note-warn">模型不可用：{config.error}</p>
              )}

              {/* The one thing the form cannot say about itself: whether these
                  values are a pin or a share. No values here — the fields below
                  are the values. */}
              {source === "cell" ? null : (
                <p className="cell-state">
                  <span className="cell-state-key">生效</span>
                  {source === "code" ? "代码默认的官方端点（本机也没有默认）" : "本机默认（本 cell 没有固定）"}
                </p>
              )}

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
                    没有读到模型目录，可在高级参数里手填。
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
                <div className="cell-segmented" role="radiogroup" aria-label="思考" data-dense="true">
                  {THINKING_STOPS.map((entry) => (
                    <button
                      key={entry.id}
                      type="button"
                      role="radio"
                      aria-checked={stop === entry.id}
                      data-active={stop === entry.id}
                      disabled={!supportsReasoning}
                      onClick={() => update(thinkingPatch(entry.id))}
                    >
                      {entry.label}
                    </button>
                  ))}
                </div>
                {supportsReasoning ? null : (
                  <span className="cell-note">这个模型声明不支持思考，保持当前值。</span>
                )}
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
                    ? "图片原样发给模型；它看不见图时会当成没收到。"
                    : "图片替换成占位说明，模型能如实回答看不到。"}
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
                  <span>会话请求头</span>
                  <input
                    aria-label="会话请求头"
                    placeholder="x-opencode-session"
                    value={profile.sessionHeader ?? ""}
                    onChange={(event) =>
                      update({ sessionHeader: event.target.value === "" ? undefined : event.target.value })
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
                <p className="cell-note">填了上下文窗口，底栏才显示占用率。</p>
                {/* Two ways into one object is why the override has to be visible. */}
                {catalogDrift.map((drift) => (
                  <p className="cell-note" key={drift.field}>
                    {drift.field}覆盖了目录值 {drift.value}
                    <button
                      type="button"
                      className="cell-link"
                      onClick={() => update(drift.patch as Partial<ModelProfile>)}
                    >
                      回到目录值
                    </button>
                  </p>
                ))}
              </details>

              {confirming === "follow" ? (
                <div className="cell-scope-actions">
                  <span className="cell-note">删除本 cell 固定的模型，改为跟随{fallback}？</span>
                  <button
                    type="button"
                    className="cell-button cell-button-primary"
                    onClick={() => void followDefault()}
                  >
                    确认
                  </button>
                  <button type="button" className="cell-button" onClick={() => setConfirming(undefined)}>
                    取消
                  </button>
                </div>
              ) : (
                <div className="cell-scope-actions">
                  <button
                    type="button"
                    className="cell-button cell-button-primary"
                    onClick={() => void save()}
                    disabled={saving || !dirty}
                  >
                    保存
                  </button>
                  <button type="button" className="cell-button" onClick={discard} disabled={!dirty}>
                    放弃修改
                  </button>
                  {/* Deleting a pin writes config.json, so it belongs to this scope. */}
                  {source === "cell" ? (
                    <button
                      type="button"
                      className="cell-button"
                      onClick={() => setConfirming("follow")}
                    >
                      删除固定，跟随本机…
                    </button>
                  ) : null}
                  <Status notice={notices.cell} />
                </div>
              )}

              {/* Writing the machine default is the one action here that reaches
                  past this cell; the line stays because the reader cannot see
                  from the controls who else it touches. */}
              <div className="cell-owner-split">
                {confirming === "default" ? (
                  <div className="cell-scope-actions">
                    <span className="cell-note">
                      {activeProvider === undefined || activeModel === undefined
                        ? "只有 models.json 里的服务/模型能写成本机默认。"
                        : `写 ${activeProvider.name ?? activeProvider.id} 的 ${profile.model}（思考 ${thinkingStopLabel(stop)}）？会影响所有没固定模型的 cell。`}
                    </span>
                    <button
                      type="button"
                      className="cell-button cell-button-primary"
                      onClick={() => void setAsDefault()}
                      disabled={activeProvider === undefined || activeModel === undefined}
                    >
                      确认
                    </button>
                    <button type="button" className="cell-button" onClick={() => setConfirming(undefined)}>
                      取消
                    </button>
                  </div>
                ) : (
                  <div className="cell-scope-actions">
                    <button
                      type="button"
                      className="cell-button"
                      onClick={() => setConfirming("default")}
                    >
                      写成本机默认…
                    </button>
                    <Status notice={notices.machine} />
                  </div>
                )}
              </div>
            </>
          )}
        </section>

        <section className="cell-scope">
          <h2 className="cell-scope-head">
            <span className="cell-scope-name">外观</span>
            <span className="cell-scope-file">这个浏览器</span>
          </h2>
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
          <div className="cell-segmented" role="radiogroup" aria-label="界面自动更新">
            <button
              type="button"
              role="radio"
              aria-checked={autoUpdate}
              data-active={autoUpdate}
              onClick={() => onAutoUpdate(true)}
            >
              自动更新界面
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={!autoUpdate}
              data-active={!autoUpdate}
              onClick={() => onAutoUpdate(false)}
            >
              手动更新界面
            </button>
          </div>
          <p className="cell-note">
            {autoUpdate ? "新构建就绪后，界面自动就地换新。" : "新构建就绪后，顶部提示「更新」，由你点击就地更新。"}
          </p>
        </section>

        <section className="cell-scope">
          <h2 className="cell-scope-head">
            <span className="cell-scope-name">宿主</span>
            <span className="cell-scope-file">这个进程</span>
          </h2>

          <div className="cell-field">
            <span>失败上限</span>
            <div className="cell-segmented" role="radiogroup" aria-label="失败上限">
              <button
                type="button"
                role="radio"
                aria-checked={failureMode === "on"}
                data-active={failureMode === "on"}
                onClick={() => {
                  setFailureMode("on");
                  setFailureEdited(true);
                  note("host", undefined);
                }}
              >
                开启
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={failureMode === "off"}
                data-active={failureMode === "off"}
                onClick={() => {
                  setFailureMode("off");
                  setFailureEdited(true);
                  note("host", undefined);
                }}
              >
                关闭
              </button>
            </div>
            {failureMode === "on" ? (
              <input
                aria-label="失败上限次数"
                type="number"
                min={1}
                step={1}
                value={failureCount}
                onChange={(event) => {
                  setFailureCount(event.target.value);
                  setFailureEdited(true);
                  note("host", undefined);
                }}
              />
            ) : null}
            {!failureValid ? <span className="cell-note cell-note-warn">上限要是正整数。</span> : null}
            <p className="cell-note">
              {failureMode === "off"
                ? "关闭后不会因失败次数以 max_failures_reached 停止。"
                : `连续失败达到 ${failureCount || "?"} 次后，本轮以 max_failures_reached 停止。`}
            </p>
          </div>

          <div className="cell-port-row">
            <label className="cell-field">
              <span>端口</span>
              <input
                aria-label="启动端口"
                type="number"
                min={1}
                max={65535}
                step={1}
                placeholder="自动"
                value={portDraft}
                onChange={(event) => {
                  setPortDraft(event.target.value);
                  setPortEdited(true);
                  note("host", undefined);
                }}
              />
            </label>
          </div>
          <div className="cell-scope-actions">
            <button
              type="button"
              className="cell-button"
              onClick={() => void saveHost()}
              disabled={savingHost || !hostValid || !hostChanged}
            >
              {savingHost ? "保存中…" : "保存"}
            </button>
          </div>
          <div className="cell-scope-actions">
            <button
              type="button"
              className="cell-button"
              onClick={() => void apply()}
              disabled={applying}
            >
              {applying ? "热替换中…" : "重建并热替换"}
            </button>
            {confirming === "restart" ? (
              <>
                <button
                  type="button"
                  className="cell-button cell-button-primary"
                  onClick={() => void restart()}
                >
                  确认重启
                </button>
                <button type="button" className="cell-button" onClick={() => setConfirming(undefined)}>
                  取消
                </button>
              </>
            ) : (
              <button
                type="button"
                className="cell-button"
                onClick={() => setConfirming("restart")}
                disabled={applying || restarting}
              >
                {restarting ? "重启中…" : "重启进程"}
              </button>
            )}
          </div>
          {/* One fixed line at the bottom of the scope: the hint explains what
              the buttons do, and a run's notice replaces it without the
              section growing, shrinking or moving. */}
          <p
            className="cell-host-hint"
            data-tone={hostHint.tone}
            title={hostHint.text}
          >
            {hostHint.text}
          </p>
        </section>
      </div>
    </div>
  );
}

function Status({ notice }: { notice?: Notice }) {
  return (
    <span className="cell-status" data-tone={notice?.tone ?? "muted"} aria-live="polite">
      {notice?.text ?? ""}
    </span>
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
