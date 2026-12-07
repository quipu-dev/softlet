import { useEffect, useRef, useState } from "react";
import type { SessionRecord } from "../types.js";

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
  error,
  onSend
}: {
  records: SessionRecord[];
  hasBlocks: boolean;
  busy: boolean;
  error: string | null;
  onSend: (text: string) => void;
}) {
  const [draft, setDraft] = useState("");
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [records.length, busy]);

  const results = new Map<string, SessionRecord>();
  for (const record of records) {
    if (record.type === "tool/result" && typeof record.data.actionId === "string") {
      results.set(record.data.actionId, record);
    }
  }

  const resolved = new Set(
    records
      .filter((record) => record.type === "approval/resolved")
      .map((record) => String(record.data.approvalId))
  );

  function send() {
    const text = draft.trim();
    if (text === "" || busy) return;
    setDraft("");
    onSend(text);
  }

  return (
    <>
      <div className="chat-body">
        {records.length === 0 ? (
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

          if (record.type === "tool/call") {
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
            const error = record.data.error;
            if (error === undefined || error === null) return null;
            return (
              <div className="msg note" key={`e-${record.seq}`}>
                这一步停下了：{String(error)}
              </div>
            );
          }

          if (record.type === "history/restore") {
            return (
              <div className="msg note" key={`h-${record.seq}`}>
                页面已回滚到一个历史版本。
              </div>
            );
          }

          return null;
        })}

        {error !== null ? <div className="error-text">{error}</div> : null}
        <div ref={bottomRef} />
      </div>

      <div className="composer">
        <textarea
          rows={2}
          value={draft}
          placeholder={busy ? "处理中…" : "说说你想让它长成什么样"}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              send();
            }
          }}
          disabled={busy}
        />
        <button className="primary" onClick={send} disabled={busy || draft.trim() === ""}>
          {busy ? "…" : "发送"}
        </button>
      </div>
    </>
  );
}
