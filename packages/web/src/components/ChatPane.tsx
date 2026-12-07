import { useEffect, useMemo, useRef, useState } from "react";
import { projectTranscript, type TurnTranscript } from "../transcript.js";
import type { SessionRecord } from "../types.js";
import { TurnProcess } from "./Transcript.js";

const HIDDEN_NOTICES = new Set(["session", "session/title", "turn/usage", "turn/start"]);

export function ChatPane({
  records,
  hasBlocks,
  running,
  detail,
  error,
  onSend,
  onStop
}: {
  records: SessionRecord[];
  hasBlocks: boolean;
  running: boolean;
  detail: boolean;
  error: string | null;
  onSend: (text: string) => void;
  onStop: () => void;
}) {
  const [draft, setDraft] = useState("");
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);

  const sections = useMemo(() => projectTranscript(records, { running }), [records, running]);

  useEffect(() => {
    const element = bodyRef.current;
    if (element === null) return;
    if (stickRef.current) element.scrollTop = element.scrollHeight;
  }, [records.length, running, sections]);

  function onScroll() {
    const element = bodyRef.current;
    if (element === null) return;
    stickRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
  }

  function send() {
    const text = draft.trim();
    if (text === "" || running) return;
    setDraft("");
    stickRef.current = true;
    onSend(text);
  }

  const turnSections = sections.filter((section) => section.kind === "turn");
  const hasContent = sections.some((section) => section.kind === "turn" || !HIDDEN_NOTICES.has(section.record.type));

  return (
    <>
      <div className="chat-body" ref={bodyRef} onScroll={onScroll}>
        {!hasContent && !running ? (
          <div className="msg note">
            {hasBlocks
              ? "说一句话继续改这个软件，比如「再加一个最近 7 天的汇总」。"
              : "这是一个空白软件。说一句话开始，比如「我想每天做 100 个俯卧撑，帮我记组数和时间」。"}
          </div>
        ) : null}

        {sections.map((section) => {
          if (section.kind === "notice") {
            const record = section.record;
            if (HIDDEN_NOTICES.has(record.type)) return null;
            if (record.type === "history/checkout" || record.type === "history/restore") {
              return (
                <div className="msg note" key={`n-${record.seq}`}>
                  页面已切换到一个历史版本。
                </div>
              );
            }
            return null;
          }

          return (
            <TurnSection
              key={section.turn.runId}
              turn={section.turn}
              detail={detail}
            />
          );
        })}

        {running && turnSections.length === 0 ? (
          <div className="msg note">
            <span className="caret" /> 正在思考…
          </div>
        ) : null}

        {error !== null ? <div className="error-text">{error}</div> : null}
      </div>

      <div className="composer">
        <textarea
          rows={2}
          value={draft}
          placeholder={running ? "正在回复…" : "说说你想让它长成什么样"}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              send();
            }
          }}
          disabled={running}
        />
        {running ? (
          <button className="ghost" onClick={onStop}>
            停止
          </button>
        ) : (
          <button className="primary" onClick={send} disabled={draft.trim() === ""}>
            发送
          </button>
        )}
      </div>
    </>
  );
}

function TurnSection({
  turn,
  detail
}: {
  turn: TurnTranscript;
  detail: boolean;
}) {
  const showProcess = detail && turn.rows.length > 0;
  const defaultOpen = turn.status === "running";
  const errorText = turn.error;
  const showStopNote = turn.status === "stopped" && !turn.answerFinal;
  const showFailure = turn.status === "failed" && errorText !== undefined && turn.answer === undefined;
  const liveAnswer = turn.answer !== undefined && !turn.answerFinal && turn.status === "running";

  return (
    <div className="turn" data-status={turn.status}>
      {turn.userText !== undefined ? <div className="msg user">{turn.userText}</div> : null}

      {showProcess ? <TurnProcess turn={turn} defaultOpen={defaultOpen} /> : null}

      {turn.answer !== undefined && turn.answer !== "" ? (
        <div className="msg assistant">
          {turn.answer}
          {liveAnswer ? <span className="caret" /> : null}
        </div>
      ) : turn.status === "running" ? (
        <div className="msg note">
          <span className="caret" /> 正在思考…
        </div>
      ) : null}

      {showStopNote ? <div className="msg note">已停止。</div> : null}
      {showFailure ? <div className="msg note">这一步失败了：{errorText}</div> : null}
    </div>
  );
}
