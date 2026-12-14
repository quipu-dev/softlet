import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  CellShell,
  hostStatus,
  staleAfter,
  type HealthSample,
  type OutboxItem,
  type StaleReason,
  type Theme
} from "@softlet/shell";
import {
  ApiError,
  attachImage,
  clearJobs as clearJobsRequest,
  followDefault as followDefaultRequest,
  getCatalog,
  getJobs,
  getJobOutput,
  getJson,
  postJson,
  stopJob as stopJobRequest,
  saveDefaults as saveDefaultsRequest,
  saveModel as saveModelRequest,
  savePort as savePortRequest,
  steerChat,
  streamChat,
  type Catalog,
  type ChatEvent,
  type Config,
  type Defaults,
  type Item,
  type JobSummary,
  type ModelProfile,
  type SessionSummary,
  type ToolImage
} from "./api.js";
import { placeContextRow } from "@softlet/shell";
import { applyTheme, readTheme, saveTheme } from "./theme.js";

/** The names a block replacement added or removed, when the record carries them. */
function changeOf(value: unknown): { change?: { added: string[]; removed: string[] } } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const record = value as { added?: unknown; removed?: unknown };
  const names = (entry: unknown): string[] =>
    Array.isArray(entry) ? entry.filter((name): name is string => typeof name === "string") : [];
  return { change: { added: names(record.added), removed: names(record.removed) } };
}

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
      ...(record.steered === true ? { steered: true } : {}),
      ...(typeof record.read === "boolean" ? { read: record.read } : {}),
      ...stamp
    };
  }
  // What the model read: a loaded block, a replacement, or an event. This was
  // the one kind the page dropped, which is why nothing about the context ever
  // reached the screen.
  if (kind === "context") {
    const mode = record.mode;
    return {
      kind: "context",
      block: String(record.block ?? ""),
      label: String(record.label ?? record.block ?? ""),
      mode: mode === "update" || mode === "event" ? mode : "load",
      ...(typeof record.title === "string" ? { title: record.title } : {}),
      text: String(record.text ?? ""),
      ...changeOf(record.change),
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
  /**
   * Sentences typed mid-turn that the host has not confirmed yet. They are on
   * screen as ordinary user bubbles but they are not in the transcript: only a
   * 202 turns one into a row, and that row is what splits the process area.
   * History never replaces this list, so a reload cannot lose them.
   */
  const [outbox, setOutbox] = useState<OutboxItem[]>([]);
  const outboxRef = useRef<OutboxItem[]>([]);
  /** The session this page displays; never the host's mutable current pointer. */
  const currentRef = useRef("");
  const historySeq = useRef(0);
  const sessionsSeq = useRef(0);
  const streamingRef = useRef(false);
  /** What the host refused because the turn was over: it becomes a turn of its own. */
  const [fallback, setFallback] = useState<
    Array<{ text: string; images?: ToolImage[]; sessionId: string }>
  >([]);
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

  // The reconcilers run from callbacks that outlive a render; they read the
  // waiting sentences through this mirror.
  useEffect(() => {
    outboxRef.current = outbox;
  }, [outbox]);

  useLayoutEffect(() => {
    applyTheme(theme);
    saveTheme(theme);
  }, [theme]);

  const refreshSessions = useCallback(async (adoptCurrent = false): Promise<string | undefined> => {
    const seq = ++sessionsSeq.current;
    const body = await getJson<{ current?: string; sessions?: SessionSummary[] }>("/api/sessions").catch(() => undefined);
    if (seq !== sessionsSeq.current || body === undefined) return undefined;
    setSessions(body.sessions ?? []);
    if (adoptCurrent && typeof body.current === "string" && body.current !== "") {
      currentRef.current = body.current;
      setCurrent(body.current);
    }
    const id = currentRef.current;
    const summary = (body.sessions ?? []).find((session) => session.id === id);
    if (summary !== undefined && typeof summary.running === "boolean") setRunning(summary.running);
    return body.current;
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
    if (next !== undefined) setConfig(next);
    if (nextCatalog !== undefined) setCatalog(nextCatalog);
  }, []);

  const loadHistory = useCallback(async (sessionId = currentRef.current): Promise<void> => {
    if (sessionId === "") return;
    const seq = ++historySeq.current;
    const body = await getJson<{ session?: string; messages?: Array<Record<string, unknown>> }>(
      `/api/history?session=${encodeURIComponent(sessionId)}`
    ).catch(() => undefined);
    if (body === undefined) return;
    if (
      seq !== historySeq.current ||
      currentRef.current !== sessionId ||
      (body.session !== undefined && body.session !== sessionId)
    ) {
      return;
    }
    setItems((body.messages ?? []).map(itemOf).filter((item): item is Item => item !== undefined));
  }, []);
  /** The steered sentences the log already carries, in order. */
  const landedStatements = useCallback(
    async (sessionId = currentRef.current): Promise<Array<{ text: string; time?: number }> | undefined> => {
      if (sessionId === "") return undefined;
      const body = await getJson<{ session?: string; messages?: Array<Record<string, unknown>> }>(
        `/api/history?session=${encodeURIComponent(sessionId)}`
      ).catch(() => undefined);
      if (body === undefined) return undefined;
      if (body.session !== undefined && body.session !== sessionId) return undefined;
      return (body.messages ?? [])
        .filter((record) => record.kind === "user" && record.steered === true)
        .map((record) => ({
          text: typeof record.text === "string" ? record.text : "",
          ...(typeof record.time === "number" ? { time: record.time } : {})
        }));
    },
    []
  );

  /**
   * A sentence that reached the log but whose 202 never arrived must not be
   * sent a second time: the resumed turn would read it twice. Matching is by
   * text and count — two identical sentences pair with two records, in order.
   *
   * Runs when the page comes back to a live host, when the host has restarted,
   * and when a turn ends; never on a timer.
   */
  const reconcile = useCallback(async (): Promise<void> => {
    const sessionId = currentRef.current;
    if (sessionId === "") return;
    const waiting = outboxRef.current.filter(
      (entry) => entry.state !== "sending" && (entry.sessionId ?? sessionId) === sessionId
    );
    if (waiting.length === 0) return;
    const landed = await landedStatements(sessionId);
    if (landed === undefined || currentRef.current !== sessionId) return;
    const taken = new Set<number>();
    const dropped = new Set<string>();
    const failed = new Set<string>();
    for (const entry of waiting) {
      const at = landed.findIndex(
        (record, index) =>
          !taken.has(index) && record.text === entry.text && (record.time ?? 0) >= (entry.time ?? 0) - 1000
      );
      if (at === -1) {
        failed.add(entry.id);
        continue;
      }
      taken.add(at);
      dropped.add(entry.id);
    }
    setOutbox((previous) =>
      previous.flatMap((entry) =>
        dropped.has(entry.id) ? [] : [failed.has(entry.id) ? { ...entry, state: "failed" as const } : entry]
      )
    );
    if (dropped.size > 0 && currentRef.current === sessionId) await loadHistory(sessionId);
  }, [landedStatements, loadHistory]);


  useEffect(() => {
    void (async () => {
      await refreshConfig();
      const currentId = await refreshSessions(true);
      if (currentId !== undefined) await loadHistory(currentId);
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
    let online = true;
    const tick = async (): Promise<void> => {
      try {
        const response = await fetch("/health", { cache: "no-store" });
        if (!response.ok) throw new Error(String(response.status));
        const health = (await response.json()) as HealthSample & {
          running?: boolean;
          runningSessions?: string[];
        };
        if (cancelled) return;
        setConnected(true);
        const displayed = currentRef.current;
        if (displayed !== "") {
          setRunning(
            Array.isArray(health.runningSessions)
              ? health.runningSessions.includes(displayed)
              : health.running === true
          );
        }
        // Capture the previous sample now: React may call the updater after
        // `known` has already moved on, which would compare a sample with itself.
        const previous = known;
        setStale((current) => staleAfter(current, health, previous));
        if (boot !== undefined && health.bootId !== undefined && health.bootId !== boot) {
          // The generation the reader asked for (or another tab's) is serving.
          setRestartingSince(undefined);
        }
        // A sentence whose answer never came is settled here, not on a timer:
        // either the host is back, or the generation that might have written it
        // is gone and the log decides.
        const back = !online || (boot !== undefined && health.bootId !== undefined && health.bootId !== boot);
        boot = health.bootId;
        known = { revision: health.revision, bootId: health.bootId };
        online = true;
        if (back) void reconcile();
      } catch {
        if (!cancelled) setConnected(false);
        online = false;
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
  }, [reconcile]);

  // A turn outlives the page: after a reload, follow the run until it ends.
  useEffect(() => {
    if (running !== true || streaming) return;
    const timer = setInterval(() => void loadHistory(currentRef.current), 700);
    return () => clearInterval(timer);
  }, [running, streaming, loadHistory]);

  // A follower's last poll can land just before the turn's final records; when
  // the host stops running, take one more look and pick up the new title.
  const wasRunning = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    if (wasRunning.current === true && running === false) {
      void refreshSessions();
      void loadHistory(currentRef.current);
      void reconcile();
    }
    wasRunning.current = running;
  }, [running, refreshSessions, loadHistory, reconcile]);

  const handle = (event: ChatEvent): void => {
    // A thought, a tool call or a block update is proof that a request has been
    // made since: whatever was waiting was drained into it, so those sentences
    // have been read, and they become boundaries.
    if (event.type === "thinking" || event.type === "tool" || event.type === "context") {
      setItems((previous) => {
        // A new event is evidence about the *active* turn only. A steering row
        // left unread in an older turn must not be rewritten by this turn.
        let activeStart = -1;
        for (let index = previous.length - 1; index >= 0; index -= 1) {
          const item = previous[index];
          if (item !== undefined && item.kind === "user" && item.steered !== true) {
            activeStart = index;
            break;
          }
        }
        if (activeStart === -1) return previous;
        return previous.map((item, index) =>
          index > activeStart && item.kind === "user" && item.steered === true && item.read === false
            ? { ...item, read: true }
            : item
        );
      });
    }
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
      if (event.type === "context") {
        // A block arrived while the turn runs: show it now, and let the next
        // history load replace this row with the logged one. A load belongs
        // above the prompt it was installed for; updates and events belong
        // where they happened.
        return placeContextRow(previous, {
          kind: "context",
          block: event.block,
          label: event.label,
          mode: event.mode,
          ...(event.title === undefined ? {} : { title: event.title }),
          text: event.text,
          ...(event.change === undefined ? {} : { change: event.change }),
          time: Date.now()
        });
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

  const send = async (
    text: string,
    images?: ToolImage[],
    sessionId = currentRef.current
  ): Promise<boolean> => {
    if (streamingRef.current || sessionId === "") return false;
    streamingRef.current = true;
    setStreaming(true);
    const optimistic: Item = {
      kind: "user",
      text,
      ...(images === undefined || images.length === 0 ? {} : { images }),
      time: Date.now()
    };
    setItems((previous) => [...previous, optimistic]);
    const controller = new AbortController();
    let received = false;
    const onEvent = (event: ChatEvent): void => {
      received = true;
      handle(event);
    };
    let accepted = false;
    try {
      await streamChat(text, onEvent, controller.signal, images, sessionId);
      accepted = true;
    } catch (failure) {
      if (!controller.signal.aborted) {
        // A turn failure is part of the transcript, not a banner above it.
        const message = failure instanceof Error ? failure.message : String(failure);
        setItems((previous) => {
          const base = received ? previous : previous.filter((item) => item !== optimistic);
          return [...base, { kind: "notice", text: `这一轮失败：${message}`, time: Date.now() }];
        });
      }
    } finally {
      streamingRef.current = false;
      setStreaming(false);
      await refreshSessions();
      if (accepted || received) await loadHistory(sessionId);
    }
    return accepted;
  };

  /**
   * Send one waiting sentence. Only the host's 202 puts it in the transcript;
   * everything else is said on the bubble itself.
   */
  const deliver = async (
    id: string,
    text: string,
    images: ToolImage[] | undefined,
    sessionId: string
  ): Promise<void> => {
    setOutbox((previous) => previous.map((entry) => (entry.id === id ? { ...entry, state: "sending" } : entry)));
    try {
      await steerChat(text, images, sessionId);
      setOutbox((previous) => previous.filter((entry) => entry.id !== id));
      if (currentRef.current !== sessionId) return;
      // Confirmed: it becomes a row where it was said, which opens the next
      // process block underneath it.
      // Delivered, not yet read: no request has carried it. The next thought,
      // tool call or block update proves one did; until then it is not a
      // boundary and the turn shows it under its own answer.
      setItems((previous) => [
        ...previous,
        {
          kind: "user",
          text,
          steered: true,
          read: false,
          ...(images === undefined || images.length === 0 ? {} : { images }),
          time: Date.now()
        }
      ]);
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) {
        // No turn is running any more. The words were meant to be sent, so they
        // become an ordinary turn of their own instead of a refusal.
        setOutbox((previous) => previous.filter((entry) => entry.id !== id));
        setFallback((previous) => [
          ...previous,
          { text, ...(images === undefined ? {} : { images }), sessionId }
        ]);
        return;
      }
      // A refusal is a fact; a broken connection is not — it may have landed.
      const state: OutboxItem["state"] = failure instanceof ApiError ? "failed" : "unconfirmed";
      setOutbox((previous) => previous.map((entry) => (entry.id === id ? { ...entry, state } : entry)));
    }
  };

  // A sentence the host refused because the turn was over becomes a turn of its
  // own — sent as soon as the transcript is free to show it.
  useEffect(() => {
    if (streaming) return;
    const next = fallback[0];
    if (next === undefined) return;
    if (currentRef.current !== next.sessionId) return;
    setFallback((previous) => previous.slice(1));
    void send(next.text, next.images, next.sessionId);
  }, [streaming, fallback, send]);

  // A message typed while the turn runs. It waits under the transcript as a
  // user bubble until the host confirms it.
  const steer = async (text: string, images?: ToolImage[]): Promise<void> => {
    const sessionId = currentRef.current;
    if (sessionId === "") return;
    const id = `out-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    setOutbox((previous) => [
      ...previous,
      {
        id,
        text,
        sessionId,
        ...(images === undefined || images.length === 0 ? {} : { images }),
        state: "sending",
        time: Date.now()
      }
    ]);
    await deliver(id, text, images, sessionId);
  };

  // Retrying asks the log first: a sentence that landed while the page was cut
  // off must not be sent twice.
  const retrySteer = async (id: string): Promise<void> => {
    const entry = outboxRef.current.find((item) => item.id === id);
    if (entry === undefined) return;
    const sessionId = entry.sessionId ?? currentRef.current;
    if (sessionId === "") return;
    const landed = await landedStatements(sessionId);
    if (landed !== undefined && landed.some((record) => record.text === entry.text && (record.time ?? 0) >= (entry.time ?? 0) - 1000)) {
      setOutbox((previous) => previous.filter((item) => item.id !== id));
      if (currentRef.current === sessionId) await loadHistory(sessionId);
      return;
    }
    await deliver(id, entry.text, entry.images, sessionId);
  };

  // Stopping is a server-side decision: closing the socket only stops the view.
  const stop = (): void => {
    const sessionId = currentRef.current;
    void postJson("/api/stop", sessionId === "" ? {} : { session: sessionId }).catch(() => undefined);
  };

  // The stopped turn keeps its half-written text; continuing replays it with a
  // reminder, so the model picks up where it left off instead of restarting.
  const resume = (): void => {
    const sessionId = currentRef.current;
    void postJson("/api/sessions/resume", sessionId === "" ? {} : { session: sessionId }).catch(() => undefined);
  };

  // The page has one visible transcript. Switching it while a stream is open
  // would mix two sessions' events; the API supports it, the view does not yet.
  const newSession = async (): Promise<void> => {
    if (streaming) return;
    const body = await postJson<{ current?: string }>("/api/sessions");
    if (typeof body.current === "string" && body.current !== "") {
      currentRef.current = body.current;
      setCurrent(body.current);
      setItems([]);
    }
    await refreshSessions();
    if (currentRef.current !== "") await loadHistory(currentRef.current);
  };

  const selectSession = async (id: string): Promise<void> => {
    if (streaming) return;
    await postJson("/api/sessions/select", { id });
    currentRef.current = id;
    setCurrent(id);
    setItems([]);
    await refreshSessions();
    await loadHistory(id);
  };

  const deleteSession = async (id: string): Promise<void> => {
    if (streaming || id === currentRef.current) return;
    try {
      await postJson("/api/sessions/delete", { id });
    } catch {
      return;
    }
    await refreshSessions();
    if (currentRef.current !== "") await loadHistory(currentRef.current);
  };

  // A rename is an appended title record, so it works for any session the page
  // can read; the list simply shows the newest title.
  const renameSession = async (id: string, title: string): Promise<void> => {
    try {
      await postJson("/api/sessions/rename", { id, title });
    } catch {
      return;
    }
    await refreshSessions();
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

  const savePort = async (port: number): Promise<number> => {
    const body = await savePortRequest(port);
    setConfig((current) => (current === undefined ? current : { ...current, port: body.port }));
    return body.port;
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
          onSteer: steer,
          onAttach: attachImage,
          onStop: stop,
          onResume: resume,
          outbox: outbox.filter((entry) => (entry.sessionId ?? current) === current),
          onRetry: (id: string) => void retrySteer(id)
        }}
        sessions={{
          sessions,
          current,
          onSelect: selectSession,
          onNew: newSession,
          onDelete: deleteSession,
          onRename: renameSession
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
        onReload={() => window.location.reload()}
        onSaveModel={saveModel}
        onFollowDefault={followDefault}
        onSaveDefaults={saveDefaults}
        onSavePort={savePort}
        onRestart={restart}
      />
    </div>
  );
}
