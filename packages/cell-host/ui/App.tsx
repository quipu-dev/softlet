import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
  followSession,
  getCatalog,
  getHealth,
  getHistory,
  getJobs,
  getJobOutput,
  getJson,
  getUi,
  postJson,
  stopJob as stopJobRequest,
  saveDefaults as saveDefaultsRequest,
  saveModel as saveModelRequest,
  savePort as savePortRequest,
  saveMaxFailures as saveMaxFailuresRequest,
  steerChat,
  streamChat,
  type Catalog,
  type ChatEvent,
  type Config,
  type Defaults,
  type FollowFrame,
  type HistoryDelta,
  type Item,
  type JobSummary,
  type ModelProfile,
  type SessionSummary,
  type ToolImage,
  type UiAssets
} from "./api.js";
import { applyTheme, readTheme, saveTheme } from "./theme.js";
import { applyChatEvent, mergeHistory } from "./live.js";
import { hotUpdate, recordAssets } from "./hot.js";
import { readPageCache, writePageCache } from "./page-cache.js";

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
  if (kind === "turn") {
    const event = record.event;
    if (event !== "start" && event !== "resume" && event !== "interrupt" && event !== "end" && event !== "abandon") {
      return undefined;
    }
    return {
      kind: "turn",
      event,
      ...(typeof record.status === "string" ? { status: record.status } : {}),
      ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
      ...stamp
    };
  }
  if (kind === "user") {
    const images = Array.isArray(record.images) ? (record.images.filter(isImage) as ToolImage[]) : [];
    return {
      kind: "user",
      text: String(record.text ?? ""),
      ...(typeof record.seq === "number" ? { seq: record.seq } : {}),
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

/** Host items as the page renders them; a kind this page does not know is dropped. */
function itemsOf(records: unknown[]): Item[] {
  return records
    .map((record) => itemOf(record as Record<string, unknown>))
    .filter((item): item is Item => item !== undefined);
}

/** A tool result may point at a stored picture the page renders. */
function isImage(value: unknown): value is ToolImage {
  if (value === null || typeof value !== "object") return false;
  const record = value as { id?: unknown; path?: unknown; mime?: unknown; mediaType?: unknown };
  const stored = typeof record.id === "string" && typeof record.mediaType === "string";
  const legacy = typeof record.path === "string" && typeof record.mime === "string";
  return stored || legacy;
}

const AUTO_UPDATE_KEY = "cell.autoupdate";

/** Off unless the reader opted in: updates otherwise wait for one click. */
function readAutoUpdate(): boolean {
  try {
    return localStorage.getItem(AUTO_UPDATE_KEY) === "1";
  } catch {
    return false;
  }
}

export function App() {
  // An in-place update remounts App with a new component type; the data the
  // last page rendered is seeded back so the shell never paints empty first
  // (see page-cache.ts).
  const cached = readPageCache();
  const [config, setConfig] = useState<Config | undefined>(cached?.config);
  /** The document theme; the page owns it and the shell renders the control. */
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [catalog, setCatalog] = useState<Catalog | undefined>(cached?.catalog);
  const [sessions, setSessions] = useState<SessionSummary[]>(cached?.sessions ?? []);
  const [current, setCurrent] = useState(cached?.current ?? "");
  const [jobs, setJobs] = useState<JobSummary[]>(cached?.jobs ?? []);
  const [jobForegroundSeconds, setJobForegroundSeconds] = useState(cached?.jobForegroundSeconds ?? 60);
  const [items, setItems] = useState<Item[]>(cached?.items ?? []);
  /** The prompt snapshot `items` starts with, so a delta can merge onto it. */
  const headRef = useRef<Item[]>(cached?.head ?? []);
  /** The last record seq `items` are authoritative up to; deltas ask from here. */
  const cursorRef = useRef(cached?.cursor ?? 0);
  /** A mirror of `items` for the merge, which runs outside a render. */
  const itemsRef = useRef<Item[]>(cached?.items ?? []);
  /**
   * Sentences typed mid-turn that the host has not confirmed yet. They are on
   * screen as ordinary user bubbles but they are not in the transcript: only a
   * 202 turns one into a row, and that row is what splits the process area.
   * History never replaces this list, so a reload cannot lose them.
   */
  const [outbox, setOutbox] = useState<OutboxItem[]>(cached?.outbox ?? []);
  /** A stable projection: a fresh array on every tick would re-run the transcript's layout effects. */
  const visibleOutbox = useMemo(
    () => outbox.filter((entry) => (entry.sessionId ?? current) === current),
    [outbox, current]
  );
  const outboxRef = useRef<OutboxItem[]>([]);
  /** Session-scoped seqs the host has already announced as carried by a request. */
  const readSeqsRef = useRef<Set<string>>(new Set());
  /** The session this page displays; never the host's mutable current pointer. */
  const currentRef = useRef(current);
  const historySeq = useRef(0);
  const sessionsSeq = useRef(0);
  const streamingRef = useRef(false);
  /** The fetch stream this page is reading for the displayed session. */
  const streamAbortRef = useRef<AbortController | null>(null);
  /** The last `runningSessions` the host reported, to notice a turn ending. */
  const knownRunning = useRef<Set<string> | undefined>(undefined);
  /** What the host refused because the turn was over: it becomes a turn of its own. */
  const [fallback, setFallback] = useState<
    Array<{ text: string; images?: ToolImage[]; sessionId: string }>
  >(cached?.fallback ?? []);
  const [streaming, setStreaming] = useState(false);
  const [connected, setConnected] = useState(true);
  /**
   * The host's per-session `running` flag. `undefined` means this page has not
   * sampled `/health` yet, which is not the same as "no turn is running": after
   * a reload the turn may well still be going, and the transcript must not
   * close it before the host has been asked.
   */
  const [running, setRunning] = useState<boolean | undefined>(cached?.running);
  /** The open page is old: a new process (`restart`) or a newer build (`apply`). */
  const [stale, setStale] = useState<StaleReason | undefined>(undefined);
  /** A newer shell is on the host; it is swapped in place, not reloaded. */
  const [pendingUpdate, setPendingUpdate] = useState<UiAssets | undefined>(undefined);
  const [autoUpdate, setAutoUpdate] = useState(readAutoUpdate);
  /** The last automatic swap failed; the banner comes back so the reader can retry. */
  const [autoFailed, setAutoFailed] = useState(false);
  const updatingRef = useRef(false);
  const [now, setNow] = useState(() => Date.now());

  // The reconcilers run from callbacks that outlive a render; they read the
  // waiting sentences through this mirror.
  useEffect(() => {
    outboxRef.current = outbox;
  }, [outbox]);

  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  // Keep the carry-over in step with what is on screen, so a hot remount
  // starts from the same data instead of an empty shell.
  useEffect(() => {
    writePageCache({
      ...(config === undefined ? {} : { config }),
      ...(catalog === undefined ? {} : { catalog }),
      sessions,
      current,
      jobs,
      jobForegroundSeconds,
      items,
      head: headRef.current,
      cursor: cursorRef.current,
      ...(running === undefined ? {} : { running }),
      outbox,
      fallback
    });
  }, [config, catalog, sessions, current, jobs, jobForegroundSeconds, items, running, outbox, fallback]);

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

  /**
   * Fold one host projection into what is on screen: the head is taken whole,
   * the body up to `prefix` is kept, and everything after it is replaced. A
   * delta from the host carries the same shape as a full history, so there is
   * one merge for the first load, a re-attach and a turn that ended.
   */
  const applyHistory = useCallback((delta: HistoryDelta): Item[] => {
    const previousHead = headRef.current;
    const head = itemsOf(delta.head);
    const tail = itemsOf(delta.items);
    headRef.current = head;
    cursorRef.current = delta.cursor;
    const merged = mergeHistory(itemsRef.current, previousHead.length, {
      head,
      prefix: delta.prefix,
      items: tail
    });
    itemsRef.current = merged;
    setItems(merged);
    return merged;
  }, []);

  /** Drop what the page knows about the displayed session's transcript. */
  const resetTranscript = useCallback((): void => {
    headRef.current = [];
    cursorRef.current = 0;
    itemsRef.current = [];
    setItems([]);
  }, []);

  const syncHistory = useCallback(
    async (sessionId = currentRef.current): Promise<void> => {
      if (sessionId === "") return;
      const seq = ++historySeq.current;
      const cursor = cursorRef.current;
      const body = await getHistory(sessionId, cursor > 0 ? cursor : undefined).catch(() => undefined);
      if (body === undefined) return;
      if (
        seq !== historySeq.current ||
        currentRef.current !== sessionId ||
        (body.session !== undefined && body.session !== sessionId)
      ) {
        return;
      }
      const merged = applyHistory(body);
      // A confirmed sentence is now in the log projection; the local waiting
      // bubble must give way to that authoritative row.
      const landedSeqs = new Set(
        merged.flatMap((item) => (item.kind === "user" && typeof item.seq === "number" ? [item.seq] : []))
      );
      setOutbox((previous) =>
        previous.filter(
          (entry) =>
            entry.state !== "waiting" ||
            entry.seq === undefined ||
            (entry.sessionId ?? sessionId) !== sessionId ||
            !landedSeqs.has(entry.seq)
        )
      );
    },
    [applyHistory]
  );
  /** The steered sentences the log already carries, in order. */
  const landedStatements = useCallback(
    async (sessionId = currentRef.current): Promise<Array<{ text: string; time?: number }> | undefined> => {
      if (sessionId === "") return undefined;
      const body = await getHistory(sessionId).catch(() => undefined);
      if (body === undefined) return undefined;
      if (body.session !== undefined && body.session !== sessionId) return undefined;
      return itemsOf([...body.head, ...body.items])
        .filter((record): record is Extract<Item, { kind: "user" }> => record.kind === "user" && record.steered === true)
        .map((record) => ({
          text: record.text,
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
   * Runs when the page comes back to a live host, when the process was replaced,
   * and when a turn ends; never on a timer.
   */
  const reconcile = useCallback(async (): Promise<void> => {
    const sessionId = currentRef.current;
    if (sessionId === "") return;
    const waiting = outboxRef.current.filter(
      (entry) =>
        (entry.state === "failed" || entry.state === "unconfirmed") &&
        (entry.sessionId ?? sessionId) === sessionId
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
    if (dropped.size > 0 && currentRef.current === sessionId) await syncHistory(sessionId);
  }, [landedStatements, syncHistory]);


  useEffect(() => {
    // The assets this page was served from are the baseline an update compares
    // against; without it the page cannot tell whether a chunk really changed.
    void getUi().then(recordAssets).catch(() => undefined);
    void (async () => {
      await refreshConfig();
      const currentId = await refreshSessions(true);
      if (currentId !== undefined) await syncHistory(currentId);
    })();
  }, [refreshConfig, refreshSessions, syncHistory]);

  // The cell rebuilds and hot-swaps its server and page artifacts. The page
  // hears about it from `/api/events` (the health poll below is the fallback)
  // and swaps its module graph in place; a new process still needs a refresh.
  //
  // A revision move means apply; a new `bootId` means a new process (crash or
  // external relaunch), which restarts the revision counter at zero.
  useEffect(() => {
    let cancelled = false;
    let known: HealthSample | undefined;
    let boot: string | undefined;
    let online = true;
    const tick = async (): Promise<void> => {
      try {
        const health: HealthSample & { running?: boolean; runningSessions?: string[] } = await getHealth();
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
        // The health poll is the cheapest running truth the list has; keep every
        // row's lamp in step with it, and refresh the roster when a turn starts
        // or ends so titles and times catch up too.
        if (Array.isArray(health.runningSessions)) {
          const runningNow = new Set(health.runningSessions);
          setSessions((previous) => {
            let changed = false;
            const next = previous.map((session) => {
              const isRunning = runningNow.has(session.id);
              if ((session.running === true) === isRunning) return session;
              changed = true;
              return { ...session, running: isRunning };
            });
            return changed ? next : previous;
          });
          const before = knownRunning.current;
          if (
            before !== undefined &&
            (before.size !== runningNow.size || [...runningNow].some((id) => !before.has(id)))
          ) {
            void refreshSessions();
          }
          knownRunning.current = runningNow;
        }
        // Capture the previous sample now: React may call the updater after
        // `known` has already moved on, which would compare a sample with itself.
        const previous = known;
        setStale((current) => staleAfter(current, health, previous));
        // The push channel normally names a new build first; if it was missed,
        // the revision moving here still gives an automatic update its assets.
        if (
          previous !== undefined &&
          previous.revision !== undefined &&
          health.revision !== undefined &&
          health.revision !== previous.revision
        ) {
          setAutoFailed(false);
          void getUi()
            .then(setPendingUpdate)
            .catch(() => undefined);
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
  }, [reconcile, refreshSessions]);

  // The push channel: the serving generation tells the page the moment a
  // newer one takes over, so no poll interval decides when an update appears.
  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const source = new EventSource("/api/events");
    const onMessage = (message: MessageEvent<string>): void => {
      try {
        const event = JSON.parse(message.data) as { type?: string };
        if (event.type !== "update") return;
        setAutoFailed(false);
        void getUi()
          .then(setPendingUpdate)
          .catch(() => undefined);
      } catch {
        // an unreadable frame is not worth closing the stream for
      }
    };
    source.addEventListener("message", onMessage);
    return () => {
      source.removeEventListener("message", onMessage);
      source.close();
    };
  }, []);

  const applyUpdate = useCallback(async (): Promise<void> => {
    if (updatingRef.current) return;
    updatingRef.current = true;
    try {
      // `hot` mounts the new entry chunk into this root; `reload` was started
      // by `hotUpdate` itself when the shared vendor chunk changed.
      const mode = await hotUpdate(getUi);
      if (mode === "none") {
        // The rebuild did not change the page bundle: this page is current,
        // so the stale prompt has nothing left to offer.
        setPendingUpdate(undefined);
        setAutoFailed(false);
        setStale((current) => (current === "restart" ? current : undefined));
      }
    } catch (error) {
      // A failed in-place update keeps the page exactly as it was: the reader
      // can try again from the stale prompt instead of being reloaded into the
      // same failure.
      setAutoFailed(true);
      console.warn("[cell] page update failed", error);
    } finally {
      updatingRef.current = false;
    }
  }, []);

  // Automatic updates wait for a safe point: while a turn streams its socket
  // owns the transcript, so the swap happens the moment the stream ends.
  useEffect(() => {
    if (pendingUpdate === undefined || !autoUpdate || streaming) return;
    void applyUpdate();
  }, [pendingUpdate, autoUpdate, streaming, applyUpdate]);

  const handle = (event: ChatEvent, sessionId: string): void => {
    if (event.type === "steer") {
      // The host only emits this when a request carries the sentence, so this
      // is the first moment it may split the process area. It never comes from
      // the stream shape of the request already in flight.
      readSeqsRef.current.add(`${sessionId}:${event.seq}`);
      setOutbox((previous) =>
        previous.filter(
          (entry) =>
            !(entry.state === "waiting" && entry.seq === event.seq && (entry.sessionId ?? sessionId) === sessionId)
        )
      );
    }
    setItems((previous) => applyChatEvent(previous, event));
  };

  // A turn outlives the page and the socket that started it: an apply hands it
  // to a new generation, and a reload leaves a turn running with nobody reading
  // it. Follow it on the session stream instead of re-reading the transcript;
  // the sync frame is authoritative, so re-attaching after a handoff needs no
  // extra catch-up, and the last attach after a turn ends is what reconciles it.
  useEffect(() => {
    if (running !== true || streaming) return;
    const sessionId = currentRef.current;
    if (sessionId === "") return;
    const controller = new AbortController();
    const onFrame = (frame: FollowFrame): void => {
      if (currentRef.current !== sessionId) return;
      if (frame.type === "sync") {
        applyHistory(frame);
        if (!frame.running) setRunning(false);
        return;
      }
      handle(frame, sessionId);
    };
    void (async () => {
      let wait = 200;
      while (!controller.signal.aborted) {
        try {
          const result = await followSession(
            sessionId,
            cursorRef.current > 0 ? cursorRef.current : undefined,
            onFrame,
            controller.signal
          );
          if (!result.running) break;
          wait = 200;
        } catch {
          if (controller.signal.aborted) break;
          // A dropped tunnel is not the turn ending: back off and attach again.
          wait = Math.min(wait * 2, 5_000);
        }
        if (controller.signal.aborted) break;
        await new Promise((done) => setTimeout(done, wait));
      }
    })();
    return () => controller.abort();
    // `handle` only touches refs and state setters, so a stale closure is safe.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, streaming, current, applyHistory]);

  // When the host stops running, take one more look and pick up the new title.
  const wasRunning = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    if (wasRunning.current === true && running === false) {
      void refreshSessions();
      void syncHistory(currentRef.current);
      void reconcile();
    }
    wasRunning.current = running;
  }, [running, refreshSessions, syncHistory, reconcile]);

  /**
   * Stop reading the displayed session's stream without stopping its turn: the
   * host keeps running, and the target session is followed by `/health` and by
   * its history. Leaving the socket open would mix its events into whatever
   * session is on screen next.
   */
  const detachStream = (): void => {
    const controller = streamAbortRef.current;
    if (controller === null) return;
    streamAbortRef.current = null;
    controller.abort();
    streamingRef.current = false;
    setStreaming(false);
  };

  const send = async (
    text: string,
    images?: ToolImage[],
    sessionId = currentRef.current
  ): Promise<boolean> => {
    if (streamingRef.current || sessionId === "") return false;
    streamingRef.current = true;
    setStreaming(true);
    const now = Date.now();
    const optimisticStart: Item = { kind: "turn", event: "start", time: now };
    const optimistic: Item = {
      kind: "user",
      text,
      ...(images === undefined || images.length === 0 ? {} : { images }),
      time: now
    };
    const controller = new AbortController();
    streamAbortRef.current = controller;
    if (currentRef.current === sessionId) {
      setItems((previous) => [...previous, optimisticStart, optimistic]);
    }
    let received = false;
    const onEvent = (event: ChatEvent): void => {
      received = true;
      // The reader may switch sessions mid-turn; the old turn keeps running on
      // the host, but its events belong to the old transcript, not this one.
      if (currentRef.current !== sessionId) return;
      handle(event, sessionId);
    };
    let accepted = false;
    try {
      await streamChat(text, onEvent, controller.signal, images, sessionId);
      accepted = true;
    } catch (failure) {
      if (!controller.signal.aborted && currentRef.current === sessionId) {
        // A turn failure is part of the transcript, not a banner above it.
        const message = failure instanceof Error ? failure.message : String(failure);
        setItems((previous) => {
          const base = received
            ? previous
            : previous.filter((item) => item !== optimistic && item !== optimisticStart);
          return [...base, { kind: "notice", text: `这一轮失败：${message}`, time: Date.now() }];
        });
      }
    } finally {
      if (streamAbortRef.current === controller) {
        streamAbortRef.current = null;
        streamingRef.current = false;
        setStreaming(false);
      }
      // Read the log before asking the host whether it is still running: a
      // leaving generation answers "not running" while the durable turn is
      // only interrupted and waiting for its continuation.
      if ((accepted || received) && currentRef.current === sessionId) await syncHistory(sessionId);
      await refreshSessions();
    }
    return accepted;
  };

  /**
   * Send one waiting sentence. The host's 202 confirms delivery only; the
   * sentence stays outside the transcript until a request carries it.
   */
  const deliver = async (
    id: string,
    text: string,
    images: ToolImage[] | undefined,
    sessionId: string
  ): Promise<void> => {
    setOutbox((previous) => previous.map((entry) => (entry.id === id ? { ...entry, state: "sending" } : entry)));
    try {
      const confirmed = await steerChat(text, images, sessionId);
      const alreadyRead = readSeqsRef.current.has(`${sessionId}:${confirmed.seq}`);
      setOutbox((previous) =>
        previous.flatMap((entry) => {
          if (entry.id !== id) return [entry];
          return alreadyRead ? [] : [{ ...entry, state: "waiting" as const, seq: confirmed.seq }];
        })
      );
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
      if (currentRef.current === sessionId) await syncHistory(sessionId);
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

  // The page has one visible transcript. Switching detaches the old stream
  // (the host turn keeps running); a session running elsewhere does not block
  // creating, opening or deleting another one.
  const newSession = async (): Promise<void> => {
    detachStream();
    try {
      const body = await postJson<{ current?: string }>("/api/sessions");
      if (typeof body.current === "string" && body.current !== "") {
        currentRef.current = body.current;
        setCurrent(body.current);
        resetTranscript();
      }
    } catch (failure) {
      setItems((previous) => [
        ...previous,
        { kind: "notice", text: `新建会话失败：${failure instanceof Error ? failure.message : String(failure)}`, time: Date.now() }
      ]);
      return;
    }
    await refreshSessions();
    if (currentRef.current !== "") await syncHistory(currentRef.current);
  };

  const selectSession = async (id: string): Promise<void> => {
    detachStream();
    try {
      await postJson("/api/sessions/select", { id });
    } catch (failure) {
      setItems((previous) => [
        ...previous,
        {
          kind: "notice",
          text: `打开会话失败：${failure instanceof Error ? failure.message : String(failure)}`,
          time: Date.now()
        }
      ]);
      return;
    }
    currentRef.current = id;
    setCurrent(id);
    resetTranscript();
    await refreshSessions();
    await syncHistory(id);
  };

  const deleteSession = async (id: string): Promise<void> => {
    if (id === currentRef.current) return;
    try {
      await postJson("/api/sessions/delete", { id });
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) {
        throw new Error("这个会话正在运行，先停止它再删除。");
      }
      throw failure;
    }
    await refreshSessions();
    if (currentRef.current !== "") await syncHistory(currentRef.current);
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
    setConfig((current) =>
      current === undefined
        ? current
        : { ...current, port: body.port, ...(body.actualPort === undefined ? {} : { actualPort: body.actualPort }) }
    );
    return body.port;
  };

  const saveMaxFailures = async (maxFailures: number | "off"): Promise<number | "off"> => {
    const body = await saveMaxFailuresRequest(maxFailures);
    setConfig((current) => (current === undefined ? current : { ...current, maxFailures: body.maxFailures }));
    return body.maxFailures;
  };

  const stopJob = async (id: string): Promise<void> => {
    await stopJobRequest(id);
    await refreshJobs();
  };

  const clearJobs = async (): Promise<void> => {
    await clearJobsRequest();
    await refreshJobs();
  };

  const apply = async (): Promise<{ ok: boolean; revision?: number; log?: string }> => {
    const result = await postJson<{ ok: boolean; revision?: number; log?: string }>("/api/apply");
    await refreshConfig().catch(() => undefined);
    return result;
  };

  // A user restart asks the launcher for a new process; the page hears the new
  // boot id on a later `/health` poll and turns that into the refresh prompt.
  const restart = async (): Promise<{ ok: boolean; restarting?: boolean; interrupted?: number }> => {
    return postJson<{ ok: boolean; restarting?: boolean; interrupted?: number }>("/api/restart");
  };

  // With automatic updates on, a new build is applied in place: no banner
  // while it waits for the stream to end or while it downloads. A new process
  // still needs a refresh, and a failed swap falls back to the banner.
  const autoHandles = autoUpdate && !autoFailed;
  const effectiveStale: StaleReason | undefined =
    stale === "restart"
      ? "restart"
      : autoHandles
        ? undefined
        : (stale ?? (pendingUpdate === undefined ? undefined : "apply"));
  const status = hostStatus({ connected, stale: effectiveStale, now });
  const onAutoUpdate = (value: boolean): void => {
    setAutoUpdate(value);
    try {
      localStorage.setItem(AUTO_UPDATE_KEY, value ? "1" : "0");
    } catch {
      // private mode: the choice holds for this page
    }
  };
  const onStatusAction = (): void => {
    if (status.action === "reload") window.location.reload();
    else if (status.action === "update") void applyUpdate();
  };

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
          outbox: visibleOutbox,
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
        onStatusAction={onStatusAction}
        autoUpdate={autoUpdate}
        onAutoUpdate={onAutoUpdate}
        onSaveModel={saveModel}
        onFollowDefault={followDefault}
        onSaveDefaults={saveDefaults}
        onSavePort={savePort}
        onSaveMaxFailures={saveMaxFailures}
        onApply={apply}
        onRestart={restart}
      />
    </div>
  );
}
