import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { Catalog, Config, Defaults, Item, ModelProfile, SessionSummary } from "../api.js";
import { Chat } from "../components/Chat.js";
import { Sessions } from "../components/Sessions.js";
import { FloatingBall } from "./FloatingBall.js";
import { Overlay, type ShellTab } from "./Overlay.js";
import { SettingsPane } from "./SettingsPane.js";
import { dockStyle, type Viewport } from "./geometry.js";
import type { HostStatus } from "../host-status.js";
import { useDock } from "./useDock.js";
import "./shell.css";

const STORAGE = {
  open: "cell.panel",
  tab: "cell.tab"
} as const;

function readOpen(): boolean {
  try {
    return sessionStorage.getItem(STORAGE.open) === "true";
  } catch {
    return false;
  }
}

function readTab(): ShellTab {
  try {
    const value = sessionStorage.getItem(STORAGE.tab);
    return value === "sessions" || value === "settings" ? value : "chat";
  } catch {
    return "chat";
  }
}

function write(storage: Storage, key: string, value: string): void {
  try {
    storage.setItem(key, value);
  } catch {
    // Private mode: the state still works for this page.
  }
}

function useViewport(): Viewport {
  const [viewport, setViewport] = useState<Viewport>(() => ({
    width: typeof window === "undefined" ? 1200 : window.innerWidth,
    height: typeof window === "undefined" ? 800 : window.innerHeight
  }));

  useEffect(() => {
    const onResize = (): void => setViewport({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  return viewport;
}

export type CellShellProps = {
  config?: Config;
  catalog?: Catalog;
  chat: {
    sessionId: string;
    items: Item[];
    streaming: boolean;
    /** The host's per-session flag; `undefined` until the page has sampled it. */
    running?: boolean;
    onSend: (text: string) => Promise<void>;
    onStop: () => void;
    /** Continue the stopped turn instead of starting a new one. */
    onResume: () => void;
  };
  sessions: {
    sessions: SessionSummary[];
    current: string;
    onSelect: (id: string) => Promise<void>;
    onNew: () => Promise<void>;
  };
  /** The one thing the host has to say, shown by the ball and the panel. */
  status: HostStatus;
  /** Re-read `/api/config` when the settings tab opens. */
  onConfigRefresh: () => Promise<void>;
  /** Replace this session's frozen prompt. */
  onReloadSystem: () => Promise<{ changed: boolean }>;
  onReload: () => void;
  onSaveModel: (profile: ModelProfile) => Promise<ModelProfile>;
  onFollowDefault: () => Promise<ModelProfile>;
  onSaveDefaults: (defaults: Defaults) => Promise<void>;
  onSavePort: (port: number) => Promise<number>;
  onRestart: () => Promise<void>;
};

export function CellShell(props: CellShellProps) {
  const [open, setOpen] = useState(readOpen);
  const [tab, setTab] = useState<ShellTab>(readTab);
  const [mounted, setMounted] = useState(false);
  const viewport = useViewport();
  const dock = useDock(useCallback(() => setOpen((current) => !current), []));

  useEffect(() => setMounted(true), []);

  useEffect(() => write(sessionStorage, STORAGE.open, String(open)), [open]);
  useEffect(() => write(sessionStorage, STORAGE.tab, tab), [tab]);

  // The prompt snapshot and the manifest can move while the page is open; the
  // settings tab is where a reader looks, so refresh when it opens.
  useEffect(() => {
    if (open && tab === "settings") void props.onConfigRefresh();
  }, [open, tab, props.onConfigRefresh]);

  const selectSession = async (id: string): Promise<void> => {
    await props.sessions.onSelect(id);
    setTab("chat");
  };

  const newSession = async (): Promise<void> => {
    await props.sessions.onNew();
    setTab("chat");
  };

  if (!mounted) return null;

  const panelStyle = dockStyle(dock.state, viewport);
  return createPortal(
    <div className="cell-layer" style={panelStyle}>
      <FloatingBall open={open} dock={dock} status={props.status} />
      <Overlay
        open={open}
        tab={tab}
        onTab={setTab}
        onClose={() => setOpen(false)}
        status={props.status}
        onReload={props.onReload}
        style={panelStyle}
        chat={
          <Chat
            // The draft lives under a per-session storage key, so a new session
            // id (including the first one that arrives after mount) must remount.
            key={props.chat.sessionId}
            sessionId={props.chat.sessionId}
            items={props.chat.items}
            streaming={props.chat.streaming}
            running={props.chat.running}
            active={open && tab === "chat"}
            onSend={props.chat.onSend}
            onStop={props.chat.onStop}
            onResume={props.chat.onResume}
          />
        }
        sessions={
          <Sessions
            sessions={props.sessions.sessions}
            current={props.sessions.current}
            onSelect={selectSession}
            onNew={newSession}
          />
        }
        settings={
          <SettingsPane
            config={props.config}
            catalog={props.catalog}
            onSave={props.onSaveModel}
            onFollowDefault={props.onFollowDefault}
            onSaveDefaults={props.onSaveDefaults}
            onSavePort={props.onSavePort}
            onRestart={props.onRestart}
            onReloadSystem={props.onReloadSystem}
          />
        }
      />
    </div>,
    document.body
  );
}
