import type { SessionSummary } from "../api.js";
import { unreadableNotice } from "../sessions.js";

/**
 * The session list: pick one or start a new one. There is no search and no
 * delete here; a minimal cell keeps only switching.
 */
export function Sessions(props: {
  sessions: SessionSummary[];
  current: string;
  onSelect: (id: string) => Promise<void>;
  onNew: () => Promise<void>;
}) {
  const notice = unreadableNotice(props.sessions);

  return (
    <div className="sessions">
      <div className="sessions-head">
        <span>{props.sessions.length} 个会话</span>
        <button onClick={() => void props.onNew()}>＋ 新建</button>
      </div>
      {notice === undefined ? null : (
        <p className="sessions-note" role="status">
          {notice}
        </p>
      )}
      {props.sessions.length === 0 ? <p className="sessions-empty">还没有会话。</p> : null}
      <ul className="sessions-list">
        {props.sessions.map((session) => {
          const readable = session.state === "ok";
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
                    {session.createdAt === undefined ? "" : ` · ${new Date(session.createdAt).toLocaleString()}`}
                  </span>
                ) : (
                  <span className="session-format">
                    {session.state === "unreadable-format" ? `格式 ${session.format ?? "未知"}` : "文件头读不了"} · 本版本读不了
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
