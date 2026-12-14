import { useEffect, useRef, useState } from "react";
import type { SessionSummary } from "../types.js";
import { writeClipboard } from "../clipboard.js";
import { filterSessions, unreadableNotice } from "../sessions.js";

/** How long the copy outcome stays on the item before it reads as an action again. */
const FEEDBACK_MS = 1500;

const COPY_LABEL = { idle: "复制 Session ID", copied: "已复制", failed: "复制失败" } as const;

type CopyState = keyof typeof COPY_LABEL;

/** The open row menu: which session it belongs to, and what it is asking. */
type Menu = { id: string; step: "actions" | "confirm" | "rename" };

/**
 * The session list: pick one, or open a row's menu for the things that belong
 * to a single session. Deleting asks again inside the same bubble — the row is
 * gone for good, and there is no undo to fall back on. Renaming asks for the
 * new title right there in the bubble.
 */
export function Sessions(props: {
  sessions: SessionSummary[];
  current: string;
  onSelect: (id: string) => Promise<void>;
  onNew: () => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onRename: (id: string, title: string) => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [menu, setMenu] = useState<Menu | undefined>(undefined);
  const [draft, setDraft] = useState("");
  const [copy, setCopy] = useState<CopyState>("idle");
  /** The open row's button and bubble: a click outside both puts the menu away. */
  const actionsRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  /** The bubble opens upward when the row sits too close to the bottom of the list. */
  const [flip, setFlip] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  const close = (): void => {
    setMenu(undefined);
    setCopy("idle");
    setFlip(false);
  };

  const open = (next: Menu): void => {
    setCopy("idle");
    // Measured from the resting position, so the placement effect starts clean.
    setFlip(false);
    setMenu(next);
  };

  useEffect(() => {
    if (menu === undefined) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (target !== null && actionsRef.current?.contains(target) === true) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menu]);

  // The list scrolls, so a bubble near the bottom would be clipped by it:
  // measure once when it opens and flip it above the row when that fits better.
  useEffect(() => {
    if (menu === undefined) return;
    const panel = menuRef.current;
    const scroller = panel?.closest(".sessions-list");
    if (panel === null || scroller === null || scroller === undefined) return;
    const box = scroller.getBoundingClientRect();
    const rect = panel.getBoundingClientRect();
    const below = box.bottom - rect.bottom;
    const above = rect.top - box.top;
    setFlip(rect.height > below && above > below);
  }, [menu]);

  useEffect(
    () => () => {
      if (timer.current !== undefined) window.clearTimeout(timer.current);
    },
    []
  );

  const copyId = async (id: string): Promise<void> => {
    const ok = await writeClipboard(id);
    setCopy(ok ? "copied" : "failed");
    if (timer.current !== undefined) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopy("idle"), FEEDBACK_MS);
  };

  /** A title of nothing but spaces is not a name; the id would come back as the label. */
  const commitRename = (id: string): void => {
    const title = draft.trim();
    if (title === "") return;
    close();
    void props.onRename(id, title);
  };

  const shown = filterSessions(props.sessions, query);
  const notice = unreadableNotice(props.sessions);

  return (
    <div className="sessions">
      <div className="sessions-head">
        <span>
          {shown.length === props.sessions.length
            ? `${props.sessions.length} 个会话`
            : `${shown.length} / ${props.sessions.length} 个会话`}
        </span>
        <button onClick={() => void props.onNew()}>＋ 新建</button>
      </div>
      <div className="sessions-search">
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索标题或 session id"
          aria-label="搜索会话"
        />
      </div>
      {notice === undefined ? null : (
        <p className="sessions-note" role="status">
          {notice}
        </p>
      )}
      {shown.length === 0 ? <p className="sessions-empty">没有匹配的会话。</p> : null}
      <ul className="sessions-list">
        {shown.map((session) => {
          const expanded = menu?.id === session.id;
          const readable = session.state === "ok";
          const stamp = session.updatedAt ?? session.createdAt;
          return (
            <li key={session.id} className={session.id === props.current ? "on" : ""} data-state={session.state}>
              <button
                className="pick"
                disabled={!readable}
                title={readable ? undefined : "本版本不认识这个会话的格式，未打开"}
                onClick={() => void props.onSelect(session.id)}
              >
                <strong>{session.title ?? session.id}</strong>
                {readable ? (
                  <span>
                    {session.records ?? 0} 条记录
                    {stamp === undefined ? "" : ` · 最后更新 ${new Date(stamp).toLocaleString()}`}
                  </span>
                ) : (
                  <span className="session-format">
                    {session.state === "unreadable-format" ? `格式 ${session.format ?? "未知"}` : "文件头读不了"} · 本版本读不了
                  </span>
                )}
              </button>
              <div className="row-actions" ref={expanded ? actionsRef : undefined}>
                <button
                  type="button"
                  className="session-more"
                  aria-label="其它操作"
                  aria-haspopup="dialog"
                  aria-expanded={expanded}
                  title="其它操作"
                  onClick={() => {
                    if (expanded) close();
                    else open({ id: session.id, step: "actions" });
                  }}
                >
                  ⋯
                </button>
                {expanded ? (
                  <div
                    className="session-menu"
                    data-flip={flip || undefined}
                    role="dialog"
                    aria-label="会话操作"
                    ref={menuRef}
                  >
                    {menu.step === "confirm" ? (
                      <>
                        <p className="session-menu-ask">删除这个会话？它的记录会一起删掉，不能撤回。</p>
                        <div className="session-menu-row">
                          <button
                            type="button"
                            className="session-menu-item"
                            onClick={() => open({ id: session.id, step: "actions" })}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            className="session-menu-item danger"
                            onClick={() => {
                              close();
                              void props.onDelete(session.id);
                            }}
                          >
                            删除
                          </button>
                        </div>
                      </>
                    ) : menu.step === "rename" ? (
                      <>
                        <input
                          className="session-menu-input"
                          value={draft}
                          aria-label="会话名"
                          placeholder="会话名"
                          autoFocus
                          onFocus={(event) => event.currentTarget.select()}
                          onChange={(event) => setDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key !== "Enter") return;
                            event.preventDefault();
                            commitRename(session.id);
                          }}
                        />
                        <div className="session-menu-row">
                          <button
                            type="button"
                            className="session-menu-item"
                            onClick={() => open({ id: session.id, step: "actions" })}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            className="session-menu-item"
                            disabled={draft.trim() === ""}
                            onClick={() => commitRename(session.id)}
                          >
                            保存
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        <p className="session-menu-id" title={session.id}>
                          {session.id}
                        </p>
                        <button
                          type="button"
                          className="session-menu-item"
                          data-state={copy}
                          onClick={() => void copyId(session.id)}
                        >
                          {COPY_LABEL[copy]}
                        </button>
                        <button
                          type="button"
                          className="session-menu-item"
                          disabled={!readable}
                          onClick={() => {
                            setDraft(session.title ?? "");
                            open({ id: session.id, step: "rename" });
                          }}
                        >
                          改会话名
                        </button>
                        <button
                          type="button"
                          className="session-menu-item danger"
                          disabled={props.sessions.length <= 1 || session.id === props.current}
                          title={
                            session.id === props.current
                              ? "不能删除当前会话"
                              : props.sessions.length <= 1
                                ? "最后一个会话不能删除"
                                : undefined
                          }
                          onClick={() => open({ id: session.id, step: "confirm" })}
                        >
                          删除会话
                        </button>
                      </>
                    )}
                  </div>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
