import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import { BlockView } from "../blocks.js";
import { ChatPane } from "../components/ChatPane.js";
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
  const [dataVersion, setDataVersion] = useState(0);
  const bootstrapped = useRef<string | null>(null);
  const pointerHandled = useRef(false);

  const dock = useDock(() => setOpen((value) => !value));

  const load = useCallback(async () => {
    const next = await api.detail(id);
    setDetail(next);
    return next;
  }, [id]);

  useEffect(() => {
    setDetail(null);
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

  async function checkout(seq: number) {
    setBusy(true);
    setError(null);
    try {
      await api.checkout(id, seq);
      await load();
      setDrawer(false);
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

  const versions = detail.versions;
  const previous = versions.cursor > 0 ? versions.entries[versions.cursor - 1] : undefined;
  const next = versions.cursor < versions.entries.length - 1 ? versions.entries[versions.cursor + 1] : undefined;
  const canUndo = previous !== undefined;
  const canRedo = next !== undefined;

  return (
    <div className="software">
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
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden>
          <path d="M21 14.5a2.5 2.5 0 0 1-2.5 2.5H8l-4.5 4V5.5A2.5 2.5 0 0 1 6 3h12.5A2.5 2.5 0 0 1 21 5.5z" />
        </svg>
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
                hasBlocks={detail.page.blocks.length > 0}
                busy={busy}
                error={chatError}
                onSend={(text) => void send(text)}
              />
            ) : (
              <QuickPane
                instances={instances}
                currentId={id}
                currentTitle={detail.page.title || detail.instance.name}
                busy={busy}
                canUndo={canUndo}
                canRedo={canRedo}
                onOpen={(next) => {
                  setOpen(false);
                  onOpen(next);
                }}
                onCreate={(name) => void createInstance(name)}
                onHistory={() => {
                  setOpen(false);
                  setDrawer(true);
                }}
                onUndo={() => {
                  setOpen(false);
                  if (previous !== undefined) void checkout(previous.seq);
                }}
                onRedo={() => {
                  setOpen(false);
                  if (next !== undefined) void checkout(next.seq);
                }}
                onHome={onHome}
                onSettings={onSettings}
              />
            )}
          </Overlay>
        </>
      ) : null}

      {drawer ? (
        <HistoryDrawer
          versions={versions}
          busy={busy}
          onCheckout={(seq) => void checkout(seq)}
          onClose={() => setDrawer(false)}
        />
      ) : null}
    </div>
  );
}
