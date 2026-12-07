import { useEffect, useRef, useState } from "react";
import {
  formatDuration,
  prettyJson,
  toolChange,
  toolSummary,
  toolTitle,
  type ThinkingRow,
  type ToolRow,
  type TurnTranscript
} from "../transcript.js";

const STATUS_GLYPH: Record<ToolRow["status"], string> = {
  running: "◌",
  ok: "✓",
  error: "✗"
};

function turnLabel(turn: TurnTranscript): string {
  const duration = formatDuration(turn.durationMs);
  const parts = [
    turn.status === "running"
      ? "正在执行"
      : turn.status === "completed"
        ? "已完成"
        : turn.status === "stopped"
          ? "已停止"
          : "失败"
  ];
  if (duration !== undefined && turn.status !== "running") parts.push(duration);
  if (turn.stepCount > 0) parts.push(`${turn.stepCount} 步`);
  if (turn.toolCount > 0) parts.push(`${turn.toolCount} 个工具`);
  return parts.join(" · ");
}

/** Running turns stay open; a completed turn folds back to its summary line. */
export function TurnProcess({ turn, defaultOpen }: { turn: TurnTranscript; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const wasRunning = useRef(turn.status === "running");

  useEffect(() => {
    if (wasRunning.current && turn.status === "completed") setOpen(false);
    wasRunning.current = turn.status === "running";
  }, [turn.status]);

  return (
    <section className="turn-process" data-open={open} data-status={turn.status}>
      <button
        type="button"
        className="turn-process-head"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="turn-process-state" />
        <span>{turnLabel(turn)}</span>
        <span className="grow" />
        <span className="transcript-chevron" data-open={open}>
          ⌄
        </span>
      </button>
      {open ? (
        <div className="turn-rows">
          {turn.rows.map((row) =>
            row.kind === "thinking" ? (
              <ThinkingRowView key={`t-${row.seq}`} row={row} />
            ) : row.kind === "narration" ? (
              <p className="turn-narration" key={`n-${row.seq}`}>
                {row.text}
              </p>
            ) : (
              <ToolRowView key={`c-${row.seq}`} row={row} />
            )
          )}
          {turn.usage !== undefined ? (
            <p className="turn-usage">
              用量 · 输入 {turn.usage.input ?? 0} · 输出 {turn.usage.output ?? 0} tokens
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function ThinkingRowView({ row }: { row: ThinkingRow }) {
  const [open, setOpen] = useState(false);
  const duration = formatDuration(row.durationMs);

  return (
    <div className="transcript-entry">
      <button
        type="button"
        className="transcript-row"
        data-kind="thinking"
        data-open={open}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="transcript-icon" data-kind="thinking">
          ◇
        </span>
        <span className="transcript-title">思考</span>
        <span className="transcript-sep">·</span>
        <span className="transcript-summary">{row.summary}</span>
        {duration !== undefined ? <span className="transcript-meta">{duration}</span> : null}
        <span className="transcript-chevron" data-open={open}>
          ⌄
        </span>
      </button>
      {open ? <pre className="transcript-body">{row.text}</pre> : null}
    </div>
  );
}

function ToolRowView({ row }: { row: ToolRow }) {
  const [open, setOpen] = useState(false);
  const duration = formatDuration(row.latencyMs);
  const change = toolChange(row.meta);
  const summary = toolSummary(row.toolName, row.arguments);
  const hasBody = row.status !== "running";

  return (
    <div className="transcript-entry">
      <button
        type="button"
        className="transcript-row"
        data-kind="tool"
        data-status={row.status}
        data-open={open}
        aria-expanded={hasBody ? open : undefined}
        onClick={() => {
          if (hasBody) setOpen((value) => !value);
        }}
      >
        <span className="transcript-icon" data-kind="tool" data-status={row.status}>
          {STATUS_GLYPH[row.status]}
        </span>
        <span className="transcript-title">{toolTitle(row.toolName)}</span>
        <span className="transcript-sep">·</span>
        <span className="transcript-summary">{summary}</span>
        {duration !== undefined ? <span className="transcript-meta">{duration}</span> : null}
        {hasBody ? (
          <span className="transcript-chevron" data-open={open}>
            ⌄
          </span>
        ) : null}
      </button>
      {open && hasBody ? (
        <div className="transcript-body transcript-body-rich">
          <div className="transcript-section">
            <span className="transcript-label">输入</span>
            <pre>{prettyJson(row.arguments)}</pre>
          </div>

          {change !== undefined ? (
            <div className="transcript-section">
              <span className="transcript-label">变更</span>
              <p className="transcript-change">{change}</p>
            </div>
          ) : null}

          {row.error !== undefined ? (
            <div className="transcript-section">
              <span className="transcript-label">错误</span>
              <pre className="error-text">{row.error}</pre>
            </div>
          ) : row.truncated ? (
            <div className="transcript-section">
              <span className="transcript-label">结果</span>
              <pre>{row.resultPreview ?? ""}</pre>
              <p className="faint small">
                结果过大（{Math.max(1, Math.round((row.resultBytes ?? 0) / 1024))}KB），仅保留前 32KB。
              </p>
            </div>
          ) : row.result !== undefined ? (
            <div className="transcript-section">
              <span className="transcript-label">结果</span>
              <pre>{prettyJson(row.result)}</pre>
            </div>
          ) : null}

          <p className="faint small transcript-timing">
            {row.startedAt !== undefined ? new Date(row.startedAt).toLocaleTimeString("zh-CN") : ""}
            {duration !== undefined ? ` · 耗时 ${duration}` : ""}
          </p>
        </div>
      ) : null}
    </div>
  );
}
