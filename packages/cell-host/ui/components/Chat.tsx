import { useEffect, useRef, useState } from "react";
import type { Item } from "../api.js";

export function Chat(props: {
  items: Item[];
  streaming: boolean;
  error?: string;
  onSend: (text: string) => Promise<void>;
  onStop: () => void;
}) {
  const [draft, setDraft] = useState("");
  const bottom = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [props.items, props.streaming]);

  const submit = (): void => {
    const text = draft.trim();
    if (text === "" || props.streaming) return;
    setDraft("");
    void props.onSend(text);
  };

  return (
    <div className="chat">
      <div className="messages">
        {props.items.length === 0 ? <p className="empty">还没有对话。说一句你想让这个软件变成什么样。</p> : null}
        {props.items.map((item, index) => (
          <Message key={index} item={item} />
        ))}
        {props.streaming ? <div className="thinking-dot">···</div> : null}
        <div ref={bottom} />
      </div>

      {props.error === undefined ? null : <p className="error">{props.error}</p>}

      <div className="composer">
        <textarea
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              submit();
            }
          }}
          placeholder="说说要改什么"
          rows={3}
        />
        {props.streaming ? (
          <button className="stop" onClick={props.onStop}>
            停止
          </button>
        ) : (
          <button className="send" onClick={submit} disabled={draft.trim() === ""}>
            发送
          </button>
        )}
      </div>
    </div>
  );
}

function Message({ item }: { item: Item }) {
  if (item.kind === "user") return <div className="msg user">{item.text}</div>;
  if (item.kind === "assistant") return <div className="msg assistant">{item.text}</div>;
  if (item.kind === "notice") return <div className="msg notice">{item.text}</div>;
  if (item.kind === "thinking") return <details className="msg thinking"><summary>思考</summary>{item.text}</details>;
  if (item.phase === "call") {
    return (
      <details className="msg tool">
        <summary>
          调用 <code>{item.name}</code>
        </summary>
        <pre>{JSON.stringify(item.arguments ?? {}, null, 2)}</pre>
      </details>
    );
  }
  return (
    <details className={`msg tool ${item.ok ? "ok" : "failed"}`}>
      <summary>
        {item.ok ? "✓" : "✕"} <code>{item.name}</code>
      </summary>
      <pre>{item.preview}</pre>
    </details>
  );
}
