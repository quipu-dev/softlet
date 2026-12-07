import { useCallback, useEffect, useRef, useState } from "react";
import { getJson, postJson, streamChat, type ChatEvent, type Config, type Item, type SessionSummary } from "./api.js";
import { Chat } from "./components/Chat.js";
import { Sessions } from "./components/Sessions.js";
import { Settings } from "./components/Settings.js";

type Route = "chat" | "settings";

function routeOf(hash: string): Route {
  return hash.replace(/^#/, "") === "/settings" ? "settings" : "chat";
}

function itemOf(record: Record<string, unknown>): Item | undefined {
  const kind = record.kind;
  if (kind === "user") return { kind: "user", text: String(record.text ?? "") };
  if (kind === "assistant") return { kind: "assistant", text: String(record.text ?? "") };
  if (kind === "thinking") return { kind: "thinking", text: String(record.text ?? "") };
  if (kind === "notice") return { kind: "notice", text: String(record.text ?? "") };
  if (kind === "tool") {
    return record.phase === "call"
      ? { kind: "tool", phase: "call", name: String(record.name ?? "tool"), arguments: record.arguments }
      : {
          kind: "tool",
          phase: "result",
          name: String(record.name ?? "tool"),
          ok: record.ok === true,
          preview: String(record.preview ?? "")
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
  const [panel, setPanel] = useState(false);
  const [tab, setTab] = useState<"chat" | "sessions">("chat");
  const [error, setError] = useState<string | undefined>(undefined);
  const abort = useRef<AbortController | null>(null);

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

  const closeOpen = (list: Item[]): Item[] =>
    list.map((item) => (item.kind === "assistant" || item.kind === "thinking" ? { ...item, open: false } : item));

  const handle = (event: ChatEvent): void => {
    setItems((previous) => {
      if (event.type === "text") {
        const last = previous.at(-1);
        if (last?.kind === "assistant" && last.open === true) {
          return [...previous.slice(0, -1), { ...last, text: last.text + event.text }];
        }
        return [...closeOpen(previous), { kind: "assistant", text: event.text, open: true }];
      }
      if (event.type === "thinking") {
        const last = previous.at(-1);
        if (last?.kind === "thinking" && last.open === true) {
          return [...previous.slice(0, -1), { ...last, text: last.text + event.text }];
        }
        return [...closeOpen(previous), { kind: "thinking", text: event.text, open: true }];
      }
      if (event.type === "tool" && event.phase === "call") {
        return [...closeOpen(previous), { kind: "tool", phase: "call", name: event.name, arguments: event.arguments }];
      }
      if (event.type === "tool") {
        return [
          ...closeOpen(previous),
          { kind: "tool", phase: "result", name: event.name, ok: event.ok, preview: event.preview }
        ];
      }
      if (event.type === "error") {
        return [...closeOpen(previous), { kind: "notice", text: `这一轮中止：${event.error}` }];
      }
      return closeOpen(previous);
    });
  };

  const send = async (text: string): Promise<void> => {
    if (streaming) return;
    setError(undefined);
    setStreaming(true);
    setItems((previous) => [...closeOpen(previous), { kind: "user", text }]);
    const controller = new AbortController();
    abort.current = controller;
    try {
      await streamChat(text, handle, controller.signal);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      abort.current = null;
      setStreaming(false);
      setItems((previous) => closeOpen(previous));
      await refreshSessions();
    }
  };

  const stop = (): void => {
    abort.current?.abort();
    abort.current = null;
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
          <Chat items={items} streaming={streaming} error={error} onSend={send} onStop={stop} />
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
