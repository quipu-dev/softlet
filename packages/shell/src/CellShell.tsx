import { useCallback, useEffect, useMemo, useReducer, useState } from "react";
import type { CSSProperties } from "react";
import { createPortal } from "react-dom";
import type {
  Catalog,
  Config,
  Defaults,
  Item,
  JobOutput,
  JobSummary,
  ModelProfile,
  OutboxItem,
  SessionSummary,
  Theme,
  ToolImage
} from "./types.js";
import { Chat } from "./components/Chat.js";
import { Jobs } from "./components/Jobs.js";
import { Sessions } from "./components/Sessions.js";
import type { HostStatus } from "./host-status.js";
import { contextUsage } from "./usage.js";
import { FloatingBall } from "./FloatingBall.js";
import { nextBallActivity } from "./activity.js";
import { contextReadout } from "./ball.js";
import { Overlay, type ShellTab } from "./Overlay.js";
import { SettingsPane } from "./SettingsPane.js";
import { UsageBar } from "./UsageBar.js";
import { dockStyle, type Viewport } from "./geometry.js";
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
    return value === "sessions" || value === "jobs" || value === "settings" ? value : "chat";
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

/**
 * How much of the layout viewport the soft keyboard covers. On iOS the layout
 * viewport does not shrink when the keyboard opens; only the visual viewport
 * does, so the panel would stay anchored below it. Android with
 * `interactive-widget=resizes-content` shrinks the layout viewport itself and
 * this reads zero.
 */
function readViewport(): { viewport: Viewport; keyboardInset: number } {
  const width = typeof window === "undefined" ? 1200 : window.innerWidth;
  const height = typeof window === "undefined" ? 800 : window.innerHeight;
  const visual = typeof window === "undefined" ? undefined : window.visualViewport;
  const keyboardInset =
    visual === undefined || visual === null
      ? 0
      : Math.max(0, Math.round(height - (visual.height + visual.offsetTop)));
  return { viewport: { width, height }, keyboardInset };
}

function useViewport(): { viewport: Viewport; keyboardInset: number } {
  const [state, setState] = useState(readViewport);

  useEffect(() => {
    const onResize = (): void => {
      const next = readViewport();
      setState((current) =>
        current.viewport.width === next.viewport.width &&
        current.viewport.height === next.viewport.height &&
        current.keyboardInset === next.keyboardInset
          ? current
          : next
      );
    };
    window.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("scroll", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("scroll", onResize);
    };
  }, []);

  return state;
}

export type CellShellProps = {
  config?: Config;
  /** The document theme; the page owns it and the settings tab renders it. */
  theme: Theme;
  onTheme: (theme: Theme) => void;
  catalog?: Catalog;
  chat: {
    sessionId: string;
    items: Item[];
    streaming: boolean;
    /** The host's per-session flag; `undefined` until the page has sampled it. */
    running?: boolean;
    onSend: (text: string, images?: ToolImage[]) => Promise<boolean>;
    /** A message typed while the turn runs: admitted, then sent with the next request. */
    onSteer: (text: string) => Promise<void>;
    /** Admit one picture into the cell; the page owns the transport. */
    onAttach: (file: File, name?: string) => Promise<ToolImage>;
    onStop: () => void;
    /** Continue the stopped turn instead of starting a new one. */
    onResume: () => void;
    /** Sentences typed mid-turn that the host has not confirmed yet. */
    outbox?: OutboxItem[];
    /** Deliver one of them again. */
    onRetry?: (id: string) => void;
  };
  sessions: {
    sessions: SessionSummary[];
    current: string;
    onSelect: (id: string) => Promise<void>;
    onNew: () => Promise<void>;
    onDelete: (id: string) => Promise<void>;
    onRename: (id: string, title: string) => Promise<void>;
  };
  jobs: {
    jobs: JobSummary[];
    /** Shell foreground budget, shown in the empty state. */
    foregroundSeconds: number;
    /** Read one job log tail; the page owns the transport. */
    onJobOutput: (id: string, offset?: number) => Promise<JobOutput>;
    onStop: (id: string) => Promise<void>;
    onClear: () => Promise<void>;
  };
  /** The one thing the host has to say, shown by the ball and the panel. */
  status: HostStatus;
  /** Re-read `/api/config` when the settings tab opens. */
  onConfigRefresh: () => Promise<void>;
  /** The one action the status bar offers: update in place, or refresh. */
  onStatusAction: () => void;
  /** Whether a newer shell swaps itself in without asking. */
  autoUpdate: boolean;
  onAutoUpdate: (value: boolean) => void;
  onSaveModel: (profile: ModelProfile) => Promise<ModelProfile>;
  onFollowDefault: () => Promise<ModelProfile>;
  onSaveDefaults: (defaults: Defaults) => Promise<void>;
  onSavePort: (port: number) => Promise<number>;
  onSaveMaxFailures: (maxFailures: number | "off") => Promise<number | "off">;
  onApply: () => Promise<{ ok: boolean; revision?: number; log?: string }>;
  onRestart: () => Promise<{ ok: boolean; restarting?: boolean; interrupted?: number }>;
};

export function CellShell(props: CellShellProps) {
  const [open, setOpen] = useState(readOpen);
  const [tab, setTab] = useState<ShellTab>(readTab);
  const [focusJob, setFocusJob] = useState<string | undefined>(undefined);
  const { viewport, keyboardInset } = useViewport();
  const dock = useDock(useCallback(() => setOpen((current) => !current), []));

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

  /** A transcript row asked to see its job: show the tab and expand that row. */
  const openJob = (id: string): void => {
    setFocusJob(id);
    setTab("jobs");
  };

  const runningJobs = props.jobs.jobs.filter((job) => job.status === "running" || job.status === "stopping").length;

  // The ball is the only surface that stays visible when the panel is closed:
  // a turn in flight breathes its sector, and a turn that ends while the chat
  // is not on screen lights the unread sector until the reader opens it.
  const working = props.chat.streaming || props.chat.running === true;
  const looking = open && tab === "chat";
  const [activity, reflectActivity] = useReducer(nextBallActivity, { working, unseen: false });
  useEffect(() => {
    reflectActivity({ working, looking });
  }, [working, looking]);

  // The ball's centre reads the newest request, not cumulative spend: it
  // answers "how much room is left" at a glance. The scan starts at the tail.
  const context = useMemo(
    () => contextUsage(props.chat.items, props.config?.contextWindow),
    [props.chat.items, props.config?.contextWindow]
  );
  const contextText = contextReadout(context);

  // Jobs belong to the host, so the roster can hold another session's work;
  // a row names its origin instead of hiding it.
  const sessionTitles = useMemo(() => {
    const titles: Record<string, string> = {};
    for (const session of props.sessions.sessions) {
      if (session.title !== undefined && session.title !== "") titles[session.id] = session.title;
    }
    return titles;
  }, [props.sessions.sessions]);

  // The shell renders on the very first commit, not after an effect: a hot
  // update remounts the tree, and a mount gate here would leave one painted
  // frame with no floating layer at all.
  const panelStyle = {
    ...dockStyle(dock.state, viewport),
    "--cell-keyboard-inset": `${keyboardInset}px`
  } as CSSProperties;
  return createPortal(
    <div className="cell-layer" data-shell="cell" style={panelStyle}>
      <FloatingBall
        open={open}
        dock={dock}
        status={props.status}
        working={activity.working}
        unseen={activity.unseen}
        runningJobs={runningJobs}
        contextText={contextText}
      />
      <Overlay
        open={open}
        tab={tab}
        onTab={setTab}
        onClose={() => setOpen(false)}
        status={props.status}
        onStatusAction={props.onStatusAction}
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
            onSteer={props.chat.onSteer}
            onAttach={props.chat.onAttach}
            onStop={props.chat.onStop}
            onResume={props.chat.onResume}
            {...(props.chat.outbox === undefined ? {} : { outbox: props.chat.outbox })}
            {...(props.chat.onRetry === undefined ? {} : { onRetry: props.chat.onRetry })}
            onOpenJob={openJob}
          />
        }
        sessions={
          <Sessions
            sessions={props.sessions.sessions}
            current={props.sessions.current}
            onSelect={selectSession}
            onNew={newSession}
            onDelete={props.sessions.onDelete}
            onRename={props.sessions.onRename}
          />
        }
        jobs={
          <Jobs
            jobs={props.jobs.jobs}
            active={open && tab === "jobs"}
            foregroundSeconds={props.jobs.foregroundSeconds}
            currentSessionId={props.chat.sessionId}
            sessionTitles={sessionTitles}
            onJobOutput={props.jobs.onJobOutput}
            {...(focusJob === undefined ? {} : { focusId: focusJob })}
            onFocusConsumed={() => setFocusJob(undefined)}
            onStop={props.jobs.onStop}
            onClear={props.jobs.onClear}
          />
        }
        jobsRunning={runningJobs}
        settings={
          <SettingsPane
            config={props.config}
            catalog={props.catalog}
            theme={props.theme}
            onTheme={props.onTheme}
            onSave={props.onSaveModel}
            onFollowDefault={props.onFollowDefault}
            onSaveDefaults={props.onSaveDefaults}
            onSavePort={props.onSavePort}
            onSaveMaxFailures={props.onSaveMaxFailures}
            onApply={props.onApply}
            onRestart={props.onRestart}
            autoUpdate={props.autoUpdate}
            onAutoUpdate={props.onAutoUpdate}
          />
        }
        usage={<UsageBar items={props.chat.items} contextWindow={props.config?.contextWindow} />}
      />
    </div>,
    document.body
  );
}
