import type { SessionSummary } from "../api.js";

export function Sessions(props: {
  sessions: SessionSummary[];
  current: string;
  onSelect: (id: string) => Promise<void>;
  onNew: () => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}) {
  return (
    <div className="sessions">
      <div className="sessions-head">
        <span>{props.sessions.length} 个会话</span>
        <button onClick={() => void props.onNew()}>＋ 新建</button>
      </div>
      <ul>
        {props.sessions.map((session) => (
          <li key={session.id} className={session.id === props.current ? "on" : ""}>
            <button className="pick" onClick={() => void props.onSelect(session.id)}>
              <strong>{session.title ?? session.id}</strong>
              <span>
                {session.records} 条记录 · {new Date(session.createdAt).toLocaleString()}
              </span>
            </button>
            <button
              className="drop"
              onClick={() => void props.onDelete(session.id)}
              disabled={props.sessions.length <= 1}
              title="删除会话"
            >
              删除
            </button>
          </li>
        ))}
      </ul>
      <p className="hint">会话是记忆，不是软件状态。切换会话不会改变源码。</p>
    </div>
  );
}
