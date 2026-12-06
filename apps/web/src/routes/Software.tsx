import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import { BlockView } from "../blocks.js";
import { ChatPane } from "../components/ChatPane.js";
import type { PendingApproval } from "../components/ApprovalCard.js";
import { HistoryDrawer } from "../components/HistoryDrawer.js";
import { Overlay, type OverlayPage } from "../components/Overlay.js";
import { QuickPane } from "../components/QuickPane.js";
import { useDock } from "../hooks/useDock.js";
import type { InstanceDetail, InstanceSummary, SessionRecord } from "../types.js";

export function Software({
  id,
  instances,
  onOpen,
  onHome,
  onSettings,
  onChanged
}: {
  id: string;
  instances: InstanceSummary[];
  onOpen: (id: string) => void;
  onHome: () => void;
  onSettings: () => void;
  onChanged: () => void;
}) {
  const [detail, setDetail] = useState<InstanceDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState<OverlayPage>("chat");
  const [open, setOpen] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [pending, setPending] = useState<PendingApproval | null>(null);
  const [direction, setDirection] = useState<"undo" | "redo" | null>(null);
  const [dataVersion, setDataVersion] = useState(0);
  const bootstrapped = useRef<string | null>(null);
  const pointerHandled = useRef(false);

  const dock = useDock(() => setOpen((value) => !value));

  const load = useCallback(async () => {
    const next = await api.detail(id);
    setDetail(next);
    setPending(findPending(next.session.records));
    return next;
  }, [id]);

  useEffect(() => {
    setDetail(null);
    setPending(null);
    setDirection(null);
    void load().catch((cause: unknown) =>
      setError(cause instanceof Error ? cause.message : String(cause))
    );
  }, [load]);

  // First visit to an empty instance: open the conversation so the canvas is
  // not a dead end.
  useEffect(() => {
    if (detail === null || bootstrapped.current === id) return;
    bootstrapped.current = id;
    if (detail.page.blocks.length === 0) setOpen(true);
  }, [detail, id]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (drawer) setDrawer(false);
      else if (open) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawer, open]);

  async function send(text: string) {
    setBusy(true);
    setChatError(null);
    try {
      const run = await api.message(id, text);
      await load();
      onChanged();
      if (run.status === "failed" || run.status === "stopped") {
        setChatError(run.error ?? "这一步没有完成");
      }
    } catch (cause) {
      setChatError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function decide(decision: "approved" | "rejected") {
    if (pending === null) return;
    setBusy(true);
    setChatError(null);
    try {
      await api.approve(id, pending.runId, decision);
      await load();
      onChanged();
    } catch (cause) {
      setChatError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function restore(at: string, nextDirection: "undo" | "redo" | null = null) {
    setBusy(true);
    setError(null);
    try {
      await api.restore(id, at);
      await load();
      setDrawer(false);
      setDirection(nextDirection);
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function createInstance(name: string) {
    const { instance } = await api.createInstance(name);
    onChanged();
    onOpen(instance.id);
  }

  if (error !== null && detail === null) {
    return (
      <div className="software">
        <div className="canvas">
          <p className="error-text">{error}</p>
          <button className="ghost" onClick={onHome}>
            ← 回主页
          </button>
        </div>
      </div>
    );
  }

  if (detail === null) {
    return (
      <div className="software">
        <div className="canvas canvas-empty">
          <p className="muted">正在打开…</p>
        </div>
      </div>
    );
  }

  const latest = detail.history[0];
  const canUndo = latest !== undefined && direction !== "undo";
  const canRedo = latest !== undefined && direction === "undo";

  return (
    <div className="software">
      <header className="chrome">
        <button
          className="name-pill"
          onClick={() => {
            setPage("quick");
            setOpen(true);
          }}
        >
          <span className="dot" />
          {detail.page.title || detail.instance.name}
        </button>

        <div className="chrome-actions">
          <button className="ghost" onClick={() => setDrawer(true)}>
            历史
          </button>
          <button
            className="ghost"
            disabled={!canUndo || busy}
            onClick={() => latest !== undefined && void restore(latest.at, "undo")}
          >
            撤销
          </button>
          <button
            className="ghost"
            disabled={!canRedo || busy}
            onClick={() => latest !== undefined && void restore(latest.at, "redo")}
          >
            重做
          </button>
        </div>
      </header>

      <main className="canvas">
        {detail.page.blocks.length === 0 ? (
          <div className="canvas-empty">
            <h2>{detail.page.title}</h2>
            <p className="muted">还没有任何功能。点右下角的球，说一句话，它就会长出来。</p>
            <button
              className="primary"
              onClick={() => {
                setPage("chat");
                setOpen(true);
              }}
            >
              开始对话
            </button>
          </div>
        ) : (
          <>
            <h1 className="canvas-title">{detail.page.title}</h1>
            <div className="blocks">
              {detail.page.blocks.map((block, index) => (
                <BlockView
                  key={`${block.type}-${index}`}
                  block={block}
                  instanceId={detail.instance.id}
                  tables={detail.tables}
                  refreshKey={dataVersion}
                  onChanged={() => {
                    setDataVersion((value) => value + 1);
                    void load();
                  }}
                />
              ))}
            </div>
          </>
        )}
      </main>

      <button
        className="ball"
        data-open={open}
        data-dragging={dock.dragging}
        style={{ left: dock.state.x, top: dock.state.y }}
        aria-label="对话"
        onPointerDown={(event) => {
          pointerHandled.current = true;
          dock.onPointerDown(event);
        }}
        onPointerMove={dock.onPointerMove}
        onPointerUp={dock.onPointerUp}
        onClick={() => {
          // Pointer events already toggled (or dragged); only synthetic clicks
          // without pointer events reach here.
          if (pointerHandled.current) {
            pointerHandled.current = false;
            return;
          }
          setOpen((value) => !value);
        }}
      >
        {open ? "×" : "◉"}
      </button>

      {open ? (
        <>
          <div
            style={{ position: "fixed", inset: 0, zIndex: 50 }}
            onClick={() => setOpen(false)}
            aria-hidden
          />
          <Overlay page={page} onPage={setPage} onClose={() => setOpen(false)} style={dock.panelStyle}>
            {page === "chat" ? (
              <ChatPane
                records={detail.session.records}
                busy={busy}
                pending={pending}
                error={chatError}
                onSend={(text) => void send(text)}
                onDecide={(decision) => void decide(decision)}
              />
            ) : (
              <QuickPane
                instances={instances}
                currentId={id}
                busy={busy}
                onOpen={(next) => {
                  setOpen(false);
                  onOpen(next);
                }}
                onCreate={(name) => void createInstance(name)}
                onHome={onHome}
                onSettings={onSettings}
              />
            )}
          </Overlay>
        </>
      ) : null}

      {drawer ? (
        <HistoryDrawer
          history={detail.history}
          busy={busy}
          onRestore={(at) => void restore(at)}
          onClose={() => setDrawer(false)}
        />
      ) : null}
    </div>
  );
}

/** The newest approval request that has no resolution after it. */
function findPending(records: SessionRecord[]): PendingApproval | null {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record?.type !== "approval/requested") continue;

    const approvalId = String(record.data.approvalId);
    const resolved = records
      .slice(index + 1)
      .some((later) => later.type === "approval/resolved" && String(later.data.approvalId) === approvalId);
    if (resolved) return null;

    return {
      runId: String(record.data.runId),
      approvalId,
      ...(typeof record.data.toolName === "string" ? { toolName: record.data.toolName } : {}),
      ...(record.data.risk === "write" || record.data.risk === "destructive" || record.data.risk === "read"
        ? { risk: record.data.risk }
        : {}),
      arguments: record.data.arguments,
      ...(typeof record.data.reason === "string" ? { reason: record.data.reason } : {})
    };
  }

  return null;
}
