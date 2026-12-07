import { useEffect, useRef } from "react";
import type { Item } from "../api.js";
import { groupTurns } from "../transcript.js";
import { usePersistentState } from "../hooks/usePersistentState.js";
import { TurnView } from "./Turn.js";

export function Chat(props: {
  sessionId: string;
  items: Item[];
  streaming: boolean;
  running: boolean;
  active: boolean;
  error?: string;
  onSend: (text: string) => Promise<void>;
  onStop: () => void;
}) {
  const [draft, setDraft] = usePersistentState(`cell.draft.${props.sessionId}`, "");
  const messages = useRef<HTMLDivElement | null>(null);
  const turns = groupTurns(props.items, props.streaming);
  const busy = props.streaming || props.running;

  useEffect(() => {
    if (!props.active) return;
    const element = messages.current;
    if (element !== null) element.scrollTop = element.scrollHeight;
  }, [props.items, props.streaming, props.active]);

  const submit = (): void => {
    const text = draft.trim();
    if (text === "" || busy) return;
    setDraft("");
    void props.onSend(text);
  };

  return (
    <div className="chat">
      <div className="messages" ref={messages}>
        {turns.length === 0 ? <p className="empty">还没有对话。说一句你想让这个软件变成什么样。</p> : null}
        {turns.map((turn) => (
          <TurnView key={turn.index} turn={turn} />
        ))}
        {props.streaming ? <div className="thinking-dot">···</div> : null}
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
          disabled={busy}
        />
        {busy ? (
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
