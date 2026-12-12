import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  CellShell,
  hostStatus,
  staleAfter,
  type HealthSample,
  type StaleReason,
  type Theme
} from "@softlet/shell";
import {
  attachImage,
  clearJobs as clearJobsRequest,
  followDefault as followDefaultRequest,
  getCatalog,
  getJobs,
  getJobOutput,
  getJson,
  postJson,
  stopJob as stopJobRequest,
  reloadSystem as reloadSystemRequest,
  saveDefaults as saveDefaultsRequest,
  saveModel as saveModelRequest,
  savePort as savePortRequest,
  streamChat,
  testModel as testModelRequest,
  type Catalog,
  type ChatEvent,
  type Config,
  type Defaults,
  type Item,
  type JobSummary,
  type ModelProfile,
  type ModelTestResult,
  type SessionSummary,
  type ToolImage
} from "./api.js";
import { applyTheme, readTheme, saveTheme } from "./theme.js";

function itemOf(record: Record<string, unknown>): Item | undefined {
  const kind = record.kind;
  const time = typeof record.time === "number" ? record.time : undefined;
  const stamp = time === undefined ? {} : { time };
  if (kind === "user") {
    const images = Array.isArray(record.images) ? (record.images.filter(isImage) as ToolImage[]) : [];
    return {
      kind: "user",
      text: String(record.text ?? ""),
      ...(images.length === 0 ? {} : { images }),
      ...stamp
    };
  }
  if (kind === "assistant")
    return {
      kind: "assistant",
      text: String(record.text ?? ""),
      ...(record.draft === true ? { draft: true } : {}),
      ...(record.resumed === true ? { resumed: true } : {}),
      ...stamp
    };
  if (kind === "thinking") return { kind: "thinking", text: String(record.text ?? ""), ...stamp };
  if (kind === "notice") return { kind: "notice", text: String(record.text ?? ""), ...stamp };
  if (kind === "usage") {
    const usage = (key: string): number | undefined =>
      typeof record[key] === "number" ? (record[key] as number) : undefined;
    return {
      kind: "usage",
      input: usage("input"),
      output: usage("output"),
      total: usage("total"),
      cacheRead: usage("cacheRead"),
      cacheWrite: usage("cacheWrite"),
      uncached: usage("uncached"),
      reasoning: usage("reasoning"),
      ...(record.estimated === true ? { estimated: true } : {}),
      ...(typeof record.model === "string" ? { model: record.model } : {}),
      ...stamp
    };
  }
  if (kind === "tool") {
    return record.phase === "call"
      ? {
          kind: "tool",
          phase: "call",
          name: String(record.name ?? "tool"),
          arguments: record.arguments,
          ...(typeof record.toolCallId === "string" ? { toolCallId: record.toolCallId } : {}),
          ...stamp
        }
      : {
          kind: "tool",
          phase: "result",
          name: String(record.name ?? "tool"),
          ok: record.ok === true,
          preview: String(record.preview ?? ""),
          ...(typeof record.toolCallId === "string" ? { toolCallId: record.toolCallId } : {}),
          ...(isImage(record.image) ? { image: record.image } : {}),
          ...(typeof record.sourcePath === "string" ? { sourcePath: record.sourcePath } : {}),
          ...stamp
        };
  }
  return undefined;
}

/** A tool result may point at a stored picture the page renders. */
function isImage(value: unknown): value is ToolImage {
  if (value === null || typeof value !== "object") return false;
  const record = value as { id?: unknown; path?: unknown; mime?: unknown; mediaType?: unknown };
  const stored = typeof record.id === "string" && typeof record.mediaType === "string";
  const legacy = typeof record.path === "string" && typeof record.mime === "string";
  return stored || legacy;
}

export function App() {
  const [config, setConfig] = useState<Config | undefined>(undefined);
  /** The document theme; the page owns it and the shell renders the control. */
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [catalog, setCatalog] = useState<Catalog | undefined>(undefined);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [current, setCurrent] = useState("");
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  const [jobForegroundSeconds, setJobForegroundSeconds] = useState(60);
  const [items, setItems] = useState<Item[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [connected, setConnected] = useState(true);
  /**
   * The host's per-session `running` flag. `undefined` means this page has not
   * sampled `/health` yet, which is not the same as "no turn is running": after
   * a reload the turn may well still be going, and the transcript must not
   * close it before the host has been asked.
   */
  const [running, setRunning] = useState<boolean | undefined>(undefined);
  /** The open page is old; the reader decides when to reload. */
  const [stale, setStale] = useState<StaleReason | undefined>(undefined);
  /** When the reader asked for a restart, so the shell can say it is in flight. */
  const [restartingSince, setRestartingSince] = useState<number | undefined>(undefined);
  const [now, setNow] = useState(() => Date.now());

  useLayoutEffect(() => {
    applyTheme(theme);
    saveTheme(theme);
  }, [theme]);

  const refreshSessions = useCallback(async () => {
    const body = await getJson<{ current?: string; sessions?: SessionSummary[] }>("/api/sessions").catch(() => undefined);
    if (body?.current !== undefined) setCurrent(body.current);
    setSessions(body?.sessions ?? []);
  }, []);

  const refreshJobs = useCallback(async () => {
    const body = await getJobs().catch(() => undefined);
    if (body === undefined) return;
    setJobs(body.jobs);
    setJobForegroundSeconds(body.foregroundSeconds);
  }, []);

  // Roster polling is cheap and local. It runs while the page is visible, so
  // the tab badge and the floating ball stay truthful even when the panel is
  // closed; a hidden page stops asking.
  useEffect(() => {
    void refreshJobs();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshJobs();
    }, 1500);
    const onVisible = (): void => {
      if (!document.hidden) void refreshJobs();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refreshJobs]);

  const refreshConfig = useCallback(async () => {
    const [next, nextCatalog] = await Promise.all([
      getJson<Config>("/api/config").catch(() => undefined),
      getCatalog().catch(() => undefined)
    ]);
    setConfig(next);
    if (nextCatalog !== undefined) setCatalog(nextCatalog);
  }, []);

  const loadHistory = useCallback(async () => {
    const body = await getJson<{ messages?: Array<Record<string, unknown>> }>("/api/history").catch(() => undefined);
    setItems((body?.messages ?? []).map(itemOf).filter((item): item is Item => item !== undefined));
  }, []);

  useEffect(() => {
    void (async () => {
      await refreshConfig();
      await refreshSessions();
      await loadHistory();
    })();
  }, [refreshConfig, refreshSessions, loadHistory]);

  // The cell rebuilds and restarts on demand, and the page is replaced under
  // itself. The page does not reload — a turn in progress, an expanded row and
  // the scroll position all survive — it only says it is stale.
  //
  // A restart is detected by `bootId`, not by a failed poll or a revision move:
  // the revision counter starts at zero with every process, so it cannot tell
  // "same process, still revision 0" from "new process, back to 0".
  useEffect(() => {
    let cancelled = false;
    let known: HealthSample | undefined;
    let boot: string | undefined;
    const tick = async (): Promise<void> => {
      try {
        const response = await fetch("/health", { cache: "no-store" });
        if (!response.ok) throw new Error(String(response.status));
        const health = (await response.json()) as HealthSample & { running?: boolean };
        if (cancelled) return;
        setConnected(true);
        setRunning(health.running === true);
        // Capture the previous sample now: React may call the updater after
        // `known` has already moved on, which would compare a sample with itself.
        const previous = known;
        setStale((current) => staleAfter(current, health, previous));
        if (boot !== undefined && health.bootId !== undefined && health.bootId !== boot) {
          // The generation the reader asked for (or another tab's) is serving.
          setRestartingSince(undefined);
        }
        boot = health.bootId;
        known = { revision: health.revision, bootId: health.bootId };
      } catch {
        if (!cancelled) setConnected(false);
      } finally {
        if (!cancelled) setNow(Date.now());
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), 2000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  // A turn outlives the page: after a reload, follow the run until it ends.
  useEffect(() => {
    if (running !== true || streaming) return;
    const timer = setInterval(() => void loadHistory(), 700);
    return () => clearInterval(timer);
  }, [running, streaming, loadHistory]);

  // A follower's last poll can land just before the turn's final records; when
  // the host stops running, take one more look and pick up the new title.
  const wasRunning = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    if (wasRunning.current === true && running === false) {
      void refreshSessions();
      void loadHistory();
    }
    wasRunning.current = running;
  }, [running, refreshSessions, loadHistory]);

  const handle = (event: ChatEvent): void => {
    setItems((previous) => {
      if (event.type === "text") {
        const last = previous.at(-1);
        if (last?.kind === "assistant") {
          // `time` is when the text last changed: once the turn ends it is the
          // moment the bubble was finished, and the host's record confirms it.
          return [...previous.slice(0, -1), { ...last, text: last.text + event.text, time: Date.now() }];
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
        const { type, ...usage } = event;
        return [...previous, { kind: "usage", ...usage, time: Date.now() }];
      }
      if (event.type === "tool" && event.phase === "call") {
        return [
          ...previous,
          {
            kind: "tool",
            phase: "call",
            name: event.name,
            arguments: event.arguments,
            ...(event.toolCallId === undefined ? {} : { toolCallId: event.toolCallId }),
            time: Date.now()
          }
        ];
      }
      if (event.type === "tool" && event.phase === "output") {
        return [
          ...previous,
          {
            kind: "tool",
            phase: "output",
            name: event.name,
            text: event.text,
            ...(event.toolCallId === undefined ? {} : { toolCallId: event.toolCallId }),
            time: Date.now()
          }
        ];
      }
      if (event.type === "tool") {
        return [
          ...previous,
          {
            kind: "tool",
            phase: "result",
            name: event.name,
            ok: event.ok,
            preview: event.preview,
            ...(event.toolCallId === undefined ? {} : { toolCallId: event.toolCallId }),
            ...(event.image === undefined ? {} : { image: event.image }),
            ...(event.sourcePath === undefined ? {} : { sourcePath: event.sourcePath }),
            time: Date.now()
          }
        ];
      }
      if (event.type === "error") {
        return [...previous, { kind: "notice", text: `这一轮中止：${event.error}`, time: Date.now() }];
      }
      return previous;
    });
  };

  const send = async (text: string, images?: ToolImage[]): Promise<void> => {
    if (streaming) return;
    setStreaming(true);
    setItems((previous) => [
      ...previous,
      { kind: "user", text, ...(images === undefined || images.length === 0 ? {} : { images }), time: Date.now() }
    ]);
    const controller = new AbortController();
    try {
      await streamChat(text, handle, controller.signal, images);
    } catch (failure) {
      if (!controller.signal.aborted) {
        // A turn failure is part of the transcript, not a banner above it.
        const message = failure instanceof Error ? failure.message : String(failure);
        setItems((previous) => [...previous, { kind: "notice", text: `这一轮失败：${message}`, time: Date.now() }]);
      }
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

  // The stopped turn keeps its half-written text; continuing replays it with a
  // reminder, so the model picks up where it left off instead of restarting.
  const resume = (): void => {
    void postJson("/api/sessions/resume").catch(() => undefined);
  };

  // The page has one visible transcript. Switching it while a stream is open
  // would mix two sessions' events; the API supports it, the view does not yet.
  const newSession = async (): Promise<void> => {
    if (streaming) return;
    await postJson("/api/sessions");
    await refreshSessions();
    await loadHistory();
  };

  const selectSession = async (id: string): Promise<void> => {
    if (streaming) return;
    await postJson("/api/sessions/select", { id });
    await refreshSessions();
    await loadHistory();
  };

  const deleteSession = async (id: string): Promise<void> => {
    if (streaming) return;
    await postJson("/api/sessions/delete", { id });
    await refreshSessions();
    await loadHistory();
  };

  const saveModel = async (profile: ModelProfile): Promise<ModelProfile> => {
    const body = await saveModelRequest(profile);
    await refreshConfig();
    return body.profile;
  };

  const followDefault = async (): Promise<ModelProfile> => {
    const body = await followDefaultRequest();
    await refreshConfig();
    return body.profile;
  };

  const saveDefaults = async (defaults: Defaults): Promise<void> => {
    await saveDefaultsRequest(defaults);
    await refreshConfig();
  };

  const testModel = (profile: ModelProfile): Promise<ModelTestResult> => testModelRequest(profile);

  const savePort = async (port: number): Promise<number> => {
    const body = await savePortRequest(port);
    setConfig((current) => (current === undefined ? current : { ...current, port: body.port }));
    return body.port;
  };

  const reloadSystem = async (): Promise<{ changed: boolean }> => {
    const result = await reloadSystemRequest();
    await refreshConfig();
    return { changed: result.changed };
  };

  const stopJob = async (id: string): Promise<void> => {
    await stopJobRequest(id);
    await refreshJobs();
  };

  const clearJobs = async (): Promise<void> => {
    await clearJobsRequest();
    await refreshJobs();
  };

  const restart = async (): Promise<void> => {
    setRestartingSince(Date.now());
    setNow(Date.now());
    await postJson("/api/restart").catch(() => undefined);
  };

  const status = hostStatus({ connected, restartingSince, stale, now });

  return (
    <div className="app">
      {/* The stage is this cell's own body. It stays empty on purpose: the
          software that grows here replaces it, and harness self-description
          (name, version, welcome) belongs in the settings tab. */}
      <div className="stage" />

      <CellShell
        config={config}
        theme={theme}
        onTheme={setTheme}
        catalog={catalog}
        chat={{
          sessionId: current,
          items,
          streaming,
          running,
          onSend: send,
          onAttach: attachImage,
          onStop: stop,
          onResume: resume
        }}
        sessions={{
          sessions,
          current,
          onSelect: selectSession,
          onNew: newSession,
          onDelete: deleteSession
        }}
        jobs={{
          jobs,
          foregroundSeconds: jobForegroundSeconds,
          onJobOutput: getJobOutput,
          onStop: stopJob,
          onClear: clearJobs
        }}
        status={status}
        onConfigRefresh={refreshConfig}
        onReloadSystem={reloadSystem}
        onReload={() => window.location.reload()}
        onSaveModel={saveModel}
        onFollowDefault={followDefault}
        onSaveDefaults={saveDefaults}
        onSavePort={savePort}
        onTestModel={testModel}
        onRestart={restart}
      />
    </div>
  );
}
