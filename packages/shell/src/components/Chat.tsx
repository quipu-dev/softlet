import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Item, OutboxItem, ToolImage } from "../types.js";
import { groupTurns } from "../transcript.js";
import { usePersistentState } from "../hooks/usePersistentState.js";
import { followAfterScroll, movedUpByHand, takeFollowHold } from "../scroll.js";
import { TurnView } from "./Turn.js";

function readPosition(key: string): string | undefined {
  try {
    return sessionStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

function writePosition(key: string, value: string): void {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    // private mode: the position holds for this page only
  }
}

/** What a waiting sentence is waiting for. */
const OUTBOX_TAG: Record<OutboxItem["state"], string> = {
  sending: "插话中",
  waiting: "等待模型读到",
  failed: "未送达",
  unconfirmed: "未确认"
};

export function Chat(props: {
  sessionId: string;
  items: Item[];
  streaming: boolean;
  /** The host's per-session flag; `undefined` until the page has sampled it. */
  running?: boolean;
  active: boolean;
  onSend: (text: string, images?: ToolImage[]) => Promise<boolean>;
  /** A message typed while the turn runs: admitted, then sent with the next request. */
  onSteer: (text: string, images?: ToolImage[]) => Promise<void>;
  /** Admit one picture into the cell; the page owns the transport. */
  onAttach: (file: File, name?: string) => Promise<ToolImage>;
  onStop: () => void;
  /** Continue the stopped turn the reader is looking at. */
  onResume: () => void;
  /**
   * Sentences typed mid-turn that no model request has carried yet. They are
   * ordinary user bubbles stacked under the transcript; a request carrying one
   * turns it into a row and splits the process area.
   */
  outbox?: OutboxItem[];
  /** Deliver one of them again. */
  onRetry?: (id: string) => void;
  /** Reveal a background job in the jobs tab. */
  onOpenJob?: (id: string) => void;
}) {
  const [draft, setDraft] = usePersistentState(`cell.draft.${props.sessionId}`, "");
  const scrollKey = `cell.chat.scroll.${props.sessionId}`;
  const messages = useRef<HTMLDivElement | null>(null);
  const input = useRef<HTMLTextAreaElement | null>(null);
  /** The reader is at the bottom, so new output may move the view. */
  const stick = useRef(true);
  const lastHeight = useRef(0);
  /** The scrollTop the last scroll event or our own scroll left behind, to tell which way the reader moved. */
  const lastTop = useRef(0);
  /** Move the transcript ourselves; the direction tracker must not mistake it for the reader. */
  const scrollTo = useCallback((element: HTMLDivElement, top: number): void => {
    element.scrollTop = top;
    lastTop.current = element.scrollTop;
  }, []);
  const [unseen, setUnseen] = useState(false);
  /** Pictures admitted but not sent yet; they are already in the store. */
  const [pending, setPending] = usePersistentState<ToolImage[]>(`cell.pending.${props.sessionId}`, []);
  /** Whether the saved scroll position has been applied for this mount. */
  const restored = useRef(false);
  const savedAt = useRef(0);
  const [attaching, setAttaching] = useState(false);
  const [attachError, setAttachError] = useState<string | undefined>(undefined);
  /**
   * A turn is live while this page is streaming it, or while the host says it
   * is still running. That flag also answers before the host has been asked:
   * a page that has not sampled `/health` yet must not claim the turn ended.
   */
  const live = props.streaming || props.running !== false;
  const turns = groupTurns(props.items, live);
  const busy = live;
  /** Confirmed work only: an unasked host must not start a clock on page load. */
  const working = props.streaming || props.running === true;

  const jumpToBottom = useCallback((): void => {
    const element = messages.current;
    stick.current = true;
    lastHeight.current = element?.scrollHeight ?? 0;
    setUnseen(false);
    if (element !== null) scrollTo(element, element.scrollHeight);
    writePosition(scrollKey, "bottom");
  }, [scrollKey, scrollTo]);

  // A new session starts at its latest line, not wherever the old one sat.
  useLayoutEffect(() => {
    stick.current = true;
    lastHeight.current = 0;
    setUnseen(false);
    const element = messages.current;
    if (element !== null) scrollTo(element, element.scrollHeight);
  }, [props.sessionId, scrollTo]);

  // An in-place update remounts this component; the reading position comes back
  // from the last scroll instead of jumping to the bottom of a long transcript.
  useLayoutEffect(() => {
    const element = messages.current;
    if (element === null || !props.active || restored.current) return;
    const stored = readPosition(scrollKey);
    if (stored === undefined || stored === "bottom") {
      restored.current = true;
      stick.current = true;
      lastHeight.current = element.scrollHeight;
      scrollTo(element, element.scrollHeight);
      return;
    }
    // A position inside the transcript is only meaningful once the transcript
    // is there; wait for the first non-empty render.
    if (props.items.length === 0) return;
    restored.current = true;
    const top = Number(stored);
    if (!Number.isFinite(top)) return;
    stick.current = false;
    scrollTo(element, top);
    lastHeight.current = element.scrollHeight;
  }, [props.items, props.active, props.sessionId, scrollKey, scrollTo]);

  // Scrolling follows the reader: only a reader already at the bottom is moved.
  useLayoutEffect(() => {
    const element = messages.current;
    if (element === null || !props.active) return;
    // A block the reader just toggled holds the view: the growth it caused must
    // not pull the transcript back to the bottom underneath the pointer.
    if (takeFollowHold(element)) stick.current = false;
    // The reader may have scrolled up since our last write before the scroll
    // event had its turn: the live view is already theirs, so following this
    // growth would yank it back to the bottom.
    if (stick.current && movedUpByHand(element, lastTop.current)) stick.current = false;
    const grew = element.scrollHeight > lastHeight.current;
    lastHeight.current = element.scrollHeight;
    if (stick.current) {
      scrollTo(element, element.scrollHeight);
      return;
    }
    if (grew) setUnseen(true);
    // A sentence waiting for its 202 is part of what the reader is watching: it
    // appears under the transcript, so it counts as growth like new output.
  }, [props.items, props.streaming, props.active, props.outbox, scrollTo]);

  // The composer grows with a multi-line draft, up to a share of the screen;
  // beyond that it scrolls inside. A reader already at the bottom stays there
  // while the box grows, so the last line never slips under the composer.
  useLayoutEffect(() => {
    const element = input.current;
    if (element === null || !props.active) return;
    element.style.height = "auto";
    const limit = Math.max(72, Math.min(180, Math.round(window.innerHeight * 0.28)));
    const next = Math.min(element.scrollHeight, limit);
    element.style.height = `${next}px`;
    element.style.overflowY = element.scrollHeight > limit ? "auto" : "hidden";
    const list = messages.current;
    if (list !== null && stick.current) scrollTo(list, list.scrollHeight);
  }, [draft, props.active, props.sessionId, scrollTo]);

  // On a phone the keyboard shrinks the visual viewport after the panel moves;
  // a reader who was following the bottom is put back on the last line.
  useEffect(() => {
    const visual = window.visualViewport;
    if (visual === undefined || visual === null) return;
    const onResize = (): void => {
      const list = messages.current;
      if (list !== null && stick.current && props.active) scrollTo(list, list.scrollHeight);
    };
    visual.addEventListener("resize", onResize);
    return () => visual.removeEventListener("resize", onResize);
  }, [props.active, scrollTo]);

  const onScroll = (): void => {
    const element = messages.current;
    if (element === null) return;
    const near = followAfterScroll(element, lastTop.current);
    lastTop.current = element.scrollTop;
    stick.current = near;
    if (near) {
      // Back at the bottom, so following resumes; a hold from before is stale.
      takeFollowHold(element);
      setUnseen(false);
      writePosition(scrollKey, "bottom");
      return;
    }
    const now = Date.now();
    if (now - savedAt.current > 120) {
      savedAt.current = now;
      writePosition(scrollKey, String(element.scrollTop));
    }
  };

  const addFiles = async (files: File[]): Promise<void> => {
    const pictures = files.filter((file) => file.type.startsWith("image/"));
    if (pictures.length === 0) return;
    setAttaching(true);
    setAttachError(undefined);
    try {
      for (const file of pictures) {
        const image = await props.onAttach(file, file.name);
        setPending((current) => [...current, image]);
      }
    } catch (error) {
      setAttachError(error instanceof Error ? error.message : String(error));
    } finally {
      setAttaching(false);
    }
  };

  const submit = async (): Promise<void> => {
    const text = draft.trim();
    if ((text === "" && pending.length === 0) || attaching) return;
    const images = pending;
    setDraft("");
    setPending([]);
    stick.current = true;
    setUnseen(false);
    // Mid-turn, the same box admits a message instead of starting a turn: the
    // run keeps going and the sentence rides its next request. `working` is the
    // confirmed flag — a page that has not sampled the host yet must send, not
    // steer, or it would be refused by a host with nothing running.
    if (working) {
      void props.onSteer(text, images.length === 0 ? undefined : images);
      return;
    }
    const accepted = await props.onSend(text, images.length === 0 ? undefined : images);
    if (!accepted) {
      // A refused turn never entered the log. Put the words and pictures back
      // without clobbering anything the reader typed while waiting.
      setDraft((current) => (current === "" ? text : `${text}\n${current}`));
      setPending((current) => (current.length === 0 ? images : [...images, ...current]));
    }
  };

  const attached = pending.length > 0 || attaching || attachError !== undefined;

  return (
    <div
      className="chat"
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        if (event.dataTransfer.files.length === 0) return;
        event.preventDefault();
        void addFiles([...event.dataTransfer.files]);
      }}
    >
      <div className="messages-wrap">
        <div
          className="messages"
          ref={messages}
          data-scroll
          onScroll={onScroll}
          onWheel={(event) => {
            // An upward wheel turn is the reader taking the view, even before
            // the browser has moved (and reported) the scroll offset.
            const element = messages.current;
            if (event.deltaY < 0 && element !== null && element.scrollTop > 0) stick.current = false;
          }}
        >
          {turns.length === 0 ? <p className="empty">还没有对话。</p> : null}
          {turns.map((turn, index) => (
            <TurnView
              key={turn.index}
              turn={turn}
              viewKey={`${props.sessionId}:${turn.index}`}
              working={working && index === turns.length - 1}
              resumable={!busy && index === turns.length - 1 && turn.status === "stopped"}
              onResume={props.onResume}
              onOpenJob={props.onOpenJob}
            />
          ))}
          {(props.outbox ?? []).map((entry, index) => {
            const last = index === (props.outbox ?? []).length - 1;
            return (
              <div className="outbox" key={entry.id}>
                <div className="msg user">
                  <div className="msg-tag" data-state={entry.state}>
                    {OUTBOX_TAG[entry.state]}
                  </div>
                  <span>{entry.text}</span>
                </div>
                {(entry.state === "failed" || entry.state === "unconfirmed") && last && props.onRetry !== undefined ? (
                  <button type="button" className="outbox-retry" onClick={() => props.onRetry?.(entry.id)}>
                    重发
                  </button>
                ) : null}
              </div>
            );
          })}
          {props.streaming ? <div className="thinking-dot">···</div> : null}
        </div>
        {unseen ? (
          <button type="button" className="jump-bottom" onClick={jumpToBottom}>
            新内容
            <span aria-hidden="true"> ↓</span>
          </button>
        ) : null}
      </div>

      {attached ? (
        <div className="composer-attachments">
          {pending.map((image) => (
            <span className="composer-image" key={"id" in image ? image.id : image.path}>
              <img
                src={
                  "id" in image
                    ? `/api/attachment/${encodeURIComponent(image.id)}`
                    : `/api/raw?path=${encodeURIComponent(image.path)}`
                }
                alt="待发送的图片"
              />
              <button
                type="button"
                aria-label="移除这张图片"
                onClick={() => setPending((current) => current.filter((entry) => entry !== image))}
              >
                ×
              </button>
            </span>
          ))}
          {attaching ? <span className="composer-note">正在保存图片…</span> : null}
          {attachError === undefined ? null : <span className="composer-note warn">图片失败：{attachError}</span>}
        </div>
      ) : null}

      <div className="composer">
        <textarea
          ref={input}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onPaste={(event) => {
            const files = [...event.clipboardData.files];
            if (files.length === 0) return;
            event.preventDefault();
            void addFiles(files);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void submit();
            }
          }}
          placeholder={working ? "正在运行；发送会作为插话，排在模型下一次请求前" : "说说要改什么；可以粘贴或拖入截图"}
          aria-label={working ? "插话（回合进行中）" : "说说要改什么"}
          rows={3}
        />
        {/* A fixed column: the two actions keep their places whether or not a
            turn is running, so the composer never changes height mid-typing. */}
        <div className="composer-actions">
          <button className="send" onClick={() => void submit()} disabled={draft.trim() === "" && pending.length === 0}>
            {working ? "插话" : "发送"}
          </button>
          <button className="stop" onClick={props.onStop} disabled={!working}>
            停止
          </button>
        </div>
      </div>
    </div>
  );
}
