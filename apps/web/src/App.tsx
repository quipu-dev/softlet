import { useCallback, useEffect, useState } from "react";
import { api } from "./api.js";
import { BlockView } from "./blocks.js";
import type { InstanceDetail, InstanceMeta, RunSummary } from "./types.js";

type Message = { role: "user" | "assistant" | "note"; text: string };

export function App() {
  const [instances, setInstances] = useState<InstanceMeta[]>([]);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [detail, setDetail] = useState<InstanceDetail | null>(null);
  const [health, setHealth] = useState<{ kind: string; model?: string } | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [approval, setApproval] = useState<{ runId: string; approval: NonNullable<RunSummary["approval"]> } | null>(null);
  const [draft, setDraft] = useState("");
  const [createName, setCreateName] = useState("");
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  const loadInstances = useCallback(async () => {
    const result = await api.instances();
    setInstances(result.instances);
    setCurrentId((current) => current ?? result.instances[0]?.id ?? null);
  }, []);

  const loadDetail = useCallback(async (id: string) => {
    setDetail(await api.detail(id));
    setRefreshKey((value) => value + 1);
  }, []);

  useEffect(() => {
    api.health().then(setHealth).catch(() => setHealth(null));
    loadInstances().catch((cause: unknown) =>
      setError(cause instanceof Error ? cause.message : String(cause))
    );
  }, [loadInstances]);

  useEffect(() => {
    if (currentId === null) return;
    setMessages([]);
    setApproval(null);
    loadDetail(currentId).catch((cause: unknown) =>
      setError(cause instanceof Error ? cause.message : String(cause))
    );
  }, [currentId, loadDetail]);

  function applyRun(run: RunSummary) {
    if (run.status === "completed") {
      setMessages((current) => [
        ...current,
        { role: "assistant", text: run.output?.trim() || "（这一步没有文字输出）" }
      ]);
      return;
    }

    if (run.status === "waiting_for_approval" && run.approval !== undefined) {
      setApproval({ runId: run.runId, approval: run.approval });
      setMessages((current) => [...current, { role: "note", text: "AI 想修改页面，等你确认。" }]);
      return;
    }

    if (run.status === "failed" || run.status === "stopped") {
      setMessages((current) => [
        ...current,
        { role: "assistant", text: `这一步失败了：${run.error ?? "未知原因"}` }
      ]);
      return;
    }

    setMessages((current) => [...current, { role: "assistant", text: run.output ?? "已处理。" }]);
  }

  async function refresh() {
    if (currentId === null) return;
    await loadDetail(currentId);
  }

  async function send() {
    const text = draft.trim();
    if (text === "" || busy || currentId === null) return;

    setDraft("");
    setError(null);
    setBusy(true);
    setMessages((current) => [...current, { role: "user", text }]);

    try {
      const run = await api.message(currentId, text);
      applyRun(run);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function decide(decision: "approved" | "rejected") {
    if (approval === null || currentId === null || busy) return;

    setBusy(true);
    setError(null);
    const pending = approval;
    setApproval(null);

    try {
      const run = await api.approve(currentId, pending.runId, decision);
      applyRun(run);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function createInstance() {
    const name = createName.trim();
    if (name === "") return;

    setBusy(true);
    try {
      const { instance } = await api.createInstance(name);
      setCreateName("");
      setCreating(false);
      await loadInstances();
      setCurrentId(instance.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="app">
      <header className="topbar">
        <h1>Softlet</h1>
        <select
          value={currentId ?? ""}
          onChange={(event) => setCurrentId(event.target.value || null)}
          disabled={instances.length === 0}
        >
          {instances.length === 0 ? <option value="">还没有软件</option> : null}
          {instances.map((instance) => (
            <option key={instance.id} value={instance.id}>
              {instance.name}
            </option>
          ))}
        </select>
        <button className="ghost" onClick={() => setCreating((value) => !value)}>
          新建软件
        </button>
        {creating ? (
          <span className="create">
            <input
              value={createName}
              placeholder="给它起个名字"
              onChange={(event) => setCreateName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void createInstance();
              }}
            />
            <button onClick={() => void createInstance()} disabled={busy}>
              创建
            </button>
          </span>
        ) : null}
        <span className="spacer" />
        <span className="muted small">
          {health === null
            ? "连接中…"
            : health.kind === "ai"
              ? `模型已接入：${health.model ?? "unknown"}`
              : "脚本规划器（未配置模型）"}
        </span>
      </header>

      {error !== null ? (
        <p className="error banner" onClick={() => setError(null)}>
          {error}（点击关闭）
        </p>
      ) : null}

      <main className="split">
        <section className="chat">
          <div className="messages">
            {messages.length === 0 ? (
              <p className="muted hint">
                这是一个空白软件。说一句话开始生长，比如：
                <br />
                「我想每天做 100 个俯卧撑，帮我记组数和时间。」
              </p>
            ) : null}
            {messages.map((message, index) => (
              <div key={index} className={`message ${message.role}`}>
                {message.text}
              </div>
            ))}

            {approval !== null ? (
              <div className="approval">
                <strong>待确认：{labelFor(approval.approval.toolName)}</strong>
                <pre>{describeArguments(approval.approval.arguments)}</pre>
                <div className="row">
                  <button onClick={() => void decide("approved")} disabled={busy}>
                    允许
                  </button>
                  <button className="ghost" onClick={() => void decide("rejected")} disabled={busy}>
                    拒绝
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          <div className="composer">
            <textarea
              value={draft}
              placeholder={busy ? "处理中…" : "说说你想让它长成什么样"}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void send();
                }
              }}
              rows={3}
              disabled={busy || currentId === null}
            />
            <button onClick={() => void send()} disabled={busy || currentId === null || draft.trim() === ""}>
              {busy ? "…" : "发送"}
            </button>
          </div>
        </section>

        <section className="canvas">
          {detail === null ? (
            <p className="muted hint">左侧创建或选择一个软件。</p>
          ) : detail.page.blocks.length === 0 ? (
            <div className="empty">
              <h2>{detail.page.title}</h2>
              <p className="muted">还没有任何功能。左侧说一句话，它就会长出来。</p>
            </div>
          ) : (
            <>
              <h2 className="canvas-title">{detail.page.title}</h2>
              <div className="blocks">
                {detail.page.blocks.map((block, index) => (
                  <BlockView
                    key={`${block.type}-${index}`}
                    block={block}
                    instanceId={detail.instance.id}
                    refreshKey={refreshKey}
                    onChanged={(note) => {
                      setMessages((current) => [...current, { role: "note", text: note }]);
                      setRefreshKey((value) => value + 1);
                    }}
                  />
                ))}
              </div>
            </>
          )}
        </section>
      </main>
    </div>
  );
}

function labelFor(toolName: string | undefined): string {
  if (toolName === "apply_page_patch") return "修改页面";
  if (toolName === "ensure_columns") return "调整数据表";
  return toolName ?? "工具调用";
}

function describeArguments(args: unknown): string {
  if (args === null || typeof args !== "object") return "（没有参数）";
  const record = args as Record<string, unknown>;
  const blocks = record.blocks;
  if (Array.isArray(blocks)) {
    const kinds = blocks.map((block) =>
      typeof block === "object" && block !== null && "type" in block
        ? String((block as { type: unknown }).type)
        : "?"
    );
    return `页面将被替换为 ${blocks.length} 个区块：${kinds.join("、")}`;
  }
  return JSON.stringify(args, null, 2);
}
