import { useEffect, useRef, useState } from "react";
import type { SessionRecord, StreamState } from "../types.js";

const HIDDEN = new Set(["turn/start", "turn/usage", "session/title", "session"]);
const TOOL_LABELS: Record<string, string> = {
  read_page: "读取页面",
  apply_page_patch: "修改页面",
  ensure_columns: "调整数据表",
  query_rows: "查询数据",
  update_row: "修改数据",
  delete_row: "删除数据"
};

export function ChatPane({
  records,
  hasBlocks,
  busy,
  streaming,
  stream,
  detail,
  error,
  onSend,
  onStop
}: {
  records: SessionRecord[];
  hasBlocks: boolean;
  busy: boolean;
  streaming: boolean;
  stream: StreamState | null;
  detail: boolean;
  error: string | null;
  onSend: (text: string) => void;
  onStop: () => void;
}) {
  const [draft, setDraft] = useState("");
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);

  useEffect(() => {
    const element = bodyRef.current;
    if (element === null) return;
    if (stickRef.current) element.scrollTop = element.scrollHeight;
  }, [records.length, stream?.text.length, stream?.thinking.length, stream?.tools.length, busy]);

  function onScroll() {
    const element = bodyRef.current;
    if (element === null) return;
    stickRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
  }

  const results = new Map<string, SessionRecord>();
  const drafts = new Map<string, { seq: number; text: string }>();
  const finishedRuns = new Set<string>();
  for (const record of records) {
    if (record.type === "tool/result" && typeof record.data.actionId === "string") {
      results.set(record.data.actionId, record);
    }
    if (typeof record.data.runId !== "string") continue;
    if (record.type === "assistant/partial") {
      const previous = drafts.get(record.data.runId);
      drafts.set(record.data.runId, {
        seq: record.seq,
        text: (previous?.text ?? "") + String(record.data.text ?? "")
      });
    }
    if (record.type === "assistant/message") finishedRuns.add(record.data.runId);
  }

  function send() {
    const text = draft.trim();
    if (text === "" || busy) return;
    setDraft("");
    stickRef.current = true;
    onSend(text);
  }

  const hasStream = stream !== null && (stream.text !== "" || stream.thinking !== "" || stream.tools.length > 0 || streaming);

  return (
    <>
      <div className="chat-body" ref={bodyRef} onScroll={onScroll}>
        {records.length === 0 && !hasStream ? (
          <div className="msg note">
            {hasBlocks
              ? "说一句话继续改这个软件，比如「再加一个最近 7 天的汇总」。"
              : "这是一个空白软件。说一句话开始，比如「我想每天做 100 个俯卧撑，帮我记组数和时间」。"}
          </div>
        ) : null}

        {records.map((record) => {
          if (HIDDEN.has(record.type)) return null;

          if (record.type === "turn/user") {
            return (
              <div className="msg user" key={`u-${record.seq}`}>
                {String(record.data.text ?? "")}
              </div>
            );
          }

          if (record.type === "assistant/message") {
            return (
              <div className="msg assistant" key={`a-${record.seq}`}>
                {String(record.data.text ?? "")}
              </div>
            );
          }

          // A draft checkpoint is the last text of a turn the host has not
          // finished (or of one that was stopped). The live stream already
          // renders its own run, and a final message supersedes the draft.
          if (record.type === "assistant/partial") {
            const runId = String(record.data.runId ?? "");
            const draft = drafts.get(runId);
            if (draft?.seq !== record.seq) return null;
            if (finishedRuns.has(runId) || stream?.runId === runId) return null;
            if (draft.text === "") return null;
            return (
              <div className="msg assistant" key={`p-${record.seq}`}>
                {draft.text}
              </div>
            );
          }

          if (record.type === "tool/call") {
            if (!detail) return null;
            const actionId = String(record.data.actionId ?? record.data.toolName ?? record.seq);
            const result = results.get(actionId);
            const ok = result === undefined ? true : result.data.success === true;
            return (
              <div
                className="tool-chip"
                data-ok={ok}
                key={`t-${record.seq}`}
                title={JSON.stringify(record.data.arguments ?? {}, null, 2)}
              >
                {ok ? "✓" : "✗"} {TOOL_LABELS[String(record.data.toolName)] ?? String(record.data.toolName)}
                {ok || result === undefined ? "" : `：${String(result.data.error ?? "失败")}`}
              </div>
            );
          }

          if (record.type === "turn/end") {
            const endError = record.data.error;
            const stopped = record.data.status === "stopped";
            if ((endError === undefined || endError === null) && !stopped) return null;
            return (
              <div className="msg note" key={`e-${record.seq}`}>
                {endError === undefined || endError === null
                  ? "已停止。"
                  : `这一步停下了：${String(endError)}`}
              </div>
            );
          }

          if (record.type === "history/checkout" || record.type === "history/restore") {
            return (
              <div className="msg note" key={`h-${record.seq}`}>
                页面已切换到一个历史版本。
              </div>
            );
          }

          return null;
        })}

        {hasStream ? (
          <>
            {detail && stream.thinking !== "" ? (
              <details className="thinking" open={streaming}>
                <summary>思考 · {stream.thinking.length} 字</summary>
                <pre>{stream.thinking}</pre>
              </details>
            ) : null}

            {detail
              ? stream.tools.map((tool, index) => (
                  <div
                    className="tool-chip"
                    data-ok={tool.phase === "end" ? tool.ok !== false : true}
                    key={`${tool.id ?? tool.name ?? "tool"}-${index}`}
                  >
                    {tool.phase === "start" ? "…" : tool.ok === false ? "✗" : "✓"}{" "}
                    {TOOL_LABELS[tool.name ?? ""] ?? tool.name ?? "工具"}
                    {tool.error !== undefined ? `：${tool.error}` : ""}
                  </div>
                ))
              : null}

            {stream.text !== "" ? (
              <div className="msg assistant">
                {stream.text}
                {streaming ? <span className="caret" /> : null}
              </div>
            ) : streaming ? (
              <div className="msg note">
                <span className="caret" /> 正在思考…
              </div>
            ) : null}

            {stream.status === "error" && stream.error !== undefined ? (
              <div className="error-text">{stream.error}</div>
            ) : null}
          </>
        ) : null}

        {error !== null ? <div className="error-text">{error}</div> : null}
      </div>

      <div className="composer">
        <textarea
          rows={2}
          value={draft}
          placeholder={busy ? "正在回复…" : "说说你想让它长成什么样"}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              send();
            }
          }}
          disabled={busy}
        />
        {streaming ? (
          <button className="ghost" onClick={onStop}>
            停止
          </button>
        ) : (
          <button className="primary" onClick={send} disabled={busy || draft.trim() === ""}>
            {busy ? "…" : "发送"}
          </button>
        )}
      </div>
    </>
  );
}
