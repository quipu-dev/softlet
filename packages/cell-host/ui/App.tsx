import { useCallback, useEffect, useRef, useState } from "react";
import { getJson, postJson, streamChat, type ChatEvent, type Config, type Item, type SessionSummary } from "./api.js";
import { usePersistentState } from "./hooks/usePersistentState.js";
import { Chat } from "./components/Chat.js";
import { Sessions } from "./components/Sessions.js";
import { Settings } from "./components/Settings.js";

type Route = "chat" | "settings";

function routeOf(hash: string): Route {
  return hash.replace(/^#/, "") === "/settings" ? "settings" : "chat";
}

function itemOf(record: Record<string, unknown>): Item | undefined {
  const kind = record.kind;
  const time = typeof record.time === "number" ? record.time : undefined;
  const stamp = time === undefined ? {} : { time };
  if (kind === "user") return { kind: "user", text: String(record.text ?? ""), ...stamp };
  if (kind === "assistant") return { kind: "assistant", text: String(record.text ?? ""), ...stamp };
  if (kind === "thinking") return { kind: "thinking", text: String(record.text ?? ""), ...stamp };
  if (kind === "notice") return { kind: "notice", text: String(record.text ?? ""), ...stamp };
  if (kind === "usage") {
    return {
      kind: "usage",
      ...(typeof record.input === "number" ? { input: record.input } : {}),
      ...(typeof record.output === "number" ? { output: record.output } : {}),
      ...stamp
    };
  }
  if (kind === "tool") {
    return record.phase === "call"
      ? { kind: "tool", phase: "call", name: String(record.name ?? "tool"), arguments: record.arguments, ...stamp }
      : {
          kind: "tool",
          phase: "result",
          name: String(record.name ?? "tool"),
          ok: record.ok === true,
          preview: String(record.preview ?? ""),
          ...stamp
        };
  }
  return undefined;
}

export function App() {
  const [route, setRoute] = useState<Route>(() => routeOf(window.location.hash));
  const [config, setConfig] = useState<Config | undefined>(undefined);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [current, setCurrent] = useState("");
  const [items, setItems] = useState<Item[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [panel, setPanel] = usePersistentState("cell.panel", false);
  const [tab, setTab] = usePersistentState<"chat" | "sessions">("cell.tab", "chat");
  const [error, setError] = useState<string | undefined>(undefined);
  const [offline, setOffline] = useState(false);
  const [running, setRunning] = useState(false);
  const pendingReload = useRef(false);

  const refreshSessions = useCallback(async () => {
    const body = await getJson<{ current?: string; sessions?: SessionSummary[] }>("/api/sessions").catch(() => undefined);
    if (body?.current !== undefined) setCurrent(body.current);
    setSessions(body?.sessions ?? []);
  }, []);

  const loadHistory = useCallback(async () => {
    const body = await getJson<{ messages?: Array<Record<string, unknown>> }>("/api/history").catch(() => undefined);
    setItems((body?.messages ?? []).map(itemOf).filter((item): item is Item => item !== undefined));
  }, []);

  useEffect(() => {
    const onChange = (): void => setRoute(routeOf(window.location.hash));
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);

  useEffect(() => {
    void (async () => {
      setConfig(await getJson<Config>("/api/config").catch(() => undefined));
      await refreshSessions();
      await loadHistory();
    })();
  }, [refreshSessions, loadHistory]);

  // The cell rebuilds on demand: a new revision means the shell under this page
  // was replaced, so pick it up — but never in the middle of a turn. A cell
  // that restarts comes back the same way.
  useEffect(() => {
    let cancelled = false;
    let known: number | undefined;
    let missed = false;
    const tick = async (): Promise<void> => {
      try {
        const response = await fetch("/health", { cache: "no-store" });
        if (!response.ok) throw new Error(String(response.status));
        const health = (await response.json()) as { revision?: number; running?: boolean };
        if (cancelled) return;
        setRunning(health.running === true);
        setOffline(false);
        if (missed || (known !== undefined && health.revision !== known)) pendingReload.current = true;
        missed = false;
        known = health.revision;
      } catch {
        if (!cancelled) {
          missed = true;
          setOffline(true);
        }
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), 2000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (pendingReload.current && !streaming && !running) window.location.reload();
  }, [streaming, running]);

  // A turn outlives the page: after a reload, follow the run until it ends.
  useEffect(() => {
    if (!running || streaming) return;
    const timer = setInterval(() => void loadHistory(), 700);
    return () => clearInterval(timer);
  }, [running, streaming, loadHistory]);

  const handle = (event: ChatEvent): void => {
    setItems((previous) => {
      if (event.type === "text") {
        const last = previous.at(-1);
        if (last?.kind === "assistant") {
          return [...previous.slice(0, -1), { ...last, text: last.text + event.text }];
        }
        return [...previous, { kind: "assistant", text: event.text, time: Date.now() }];
      }
      if (event.type === "thinking") {
        const last = previous.at(-1);
        if (last?.kind === "thinking") {
          return [...previous.slice(0, -1), { ...last, text: last.text + event.text }];
        }
        return [...previous, { kind: "thinking", text: event.text, time: Date.now() }];
      }
      if (event.type === "usage") {
        return [
          ...previous,
          { kind: "usage", ...(event.input === undefined ? {} : { input: event.input }), ...(event.output === undefined ? {} : { output: event.output }), time: Date.now() }
        ];
      }
      if (event.type === "tool" && event.phase === "call") {
        return [...previous, { kind: "tool", phase: "call", name: event.name, arguments: event.arguments, time: Date.now() }];
      }
      if (event.type === "tool") {
        return [
          ...previous,
          { kind: "tool", phase: "result", name: event.name, ok: event.ok, preview: event.preview, time: Date.now() }
        ];
      }
      if (event.type === "error") {
        return [...previous, { kind: "notice", text: `这一轮中止：${event.error}`, time: Date.now() }];
      }
      return previous;
    });
  };

  const send = async (text: string): Promise<void> => {
    if (streaming) return;
    setError(undefined);
    setStreaming(true);
    setItems((previous) => [...previous, { kind: "user", text, time: Date.now() }]);
    const controller = new AbortController();
    try {
      await streamChat(text, handle, controller.signal);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setStreaming(false);
      await refreshSessions();
      await loadHistory();
    }
  };

  // Stopping is a server-side decision: closing the socket only stops the view.
  const stop = (): void => {
    void postJson("/api/stop").catch(() => undefined);
  };

  const newSession = async (): Promise<void> => {
    await postJson("/api/sessions");
    await refreshSessions();
    await loadHistory();
    setTab("chat");
  };

  const selectSession = async (id: string): Promise<void> => {
    await postJson("/api/sessions/select", { id });
    await refreshSessions();
    await loadHistory();
    setTab("chat");
  };

  const deleteSession = async (id: string): Promise<void> => {
    await postJson("/api/sessions/delete", { id });
    await refreshSessions();
    await loadHistory();
  };

  const restart = async (): Promise<void> => {
    await postJson("/api/restart").catch(() => undefined);
    setError("cell 正在退出。重新运行 node start.js 让它带着新代码回来。");
  };

  return (
    <div className="app">
      <div className="stage">
        <div className="stage-mark">
          <h1>{config?.name ?? "cell"}</h1>
          <p>{config?.version ?? ""} · 一个文件夹就是一个软件</p>
          <p className="stage-hint">点右下角的球开始对话。改的是这个 cell 自己的源码。</p>
        </div>
      </div>

      {route === "settings" ? (
        <Settings config={config} onClose={() => (window.location.hash = "#/")} onRestart={restart} />
      ) : null}

      {offline ? <div className="offline">cell 正在重启，页面会在它回来时自动刷新…</div> : null}

      <div className={`panel ${panel ? "open" : ""}`} aria-hidden={!panel}>
        <header className="panel-head">
          <div className="tabs">
            <button className={tab === "chat" ? "on" : ""} onClick={() => setTab("chat")}>
              对话
            </button>
            <button className={tab === "sessions" ? "on" : ""} onClick={() => setTab("sessions")}>
              会话
            </button>
          </div>
          <div className="head-right">
            <a className="link" href="#/settings" onClick={() => setPanel(false)}>
              设置
            </a>
            <button className="icon" onClick={() => setPanel(false)} aria-label="收起">
              ×
            </button>
          </div>
        </header>

        {tab === "chat" ? (
          <Chat key={current} sessionId={current} items={items} streaming={streaming} error={error} onSend={send} onStop={stop} />
        ) : (
          <Sessions
            sessions={sessions}
            current={current}
            onSelect={selectSession}
            onNew={newSession}
            onDelete={deleteSession}
          />
        )}
      </div>

      {panel ? null : (
        <button className="ball" onClick={() => setPanel(true)} title="开始对话" aria-label="对话">
          <span />
        </button>
      )}
    </div>
  );
}
