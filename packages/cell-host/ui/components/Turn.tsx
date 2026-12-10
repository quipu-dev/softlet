import { useEffect, useRef, useState } from "react";
import { backgroundReceiptOf, toolTitle, turnLabel, type ProcessRow, type Turn } from "../transcript.js";
import { CopyButton } from "./CopyButton.js";
import { Markdown } from "./Markdown.js";
import { Row } from "./Row.js";

const GLYPH = { running: "◌", ok: "✓", failed: "✗" } as const;

/** Running turns stay open; a completed turn folds back to its summary line. */
export function TurnView({
  turn,
  resumable,
  onResume
}: {
  turn: Turn;
  /** The last turn was stopped and can still be continued. */
  resumable?: boolean;
  onResume?: () => void;
}) {
  const [open, setOpen] = useState(turn.running);
  const wasRunning = useRef(turn.running);

  useEffect(() => {
    if (wasRunning.current !== turn.running) setOpen(turn.running);
    wasRunning.current = turn.running;
  }, [turn.running]);

  // Reasoning stays inside the process rows, interleaved with tool calls in the
  // order they happened; `history` re-projects it so it is still there after
  // the turn ends, when this block is folded rather than gone.

  return (
    <section className="turn" data-status={turn.status}>
      {turn.user === undefined ? null : (
        <div className="msg user">
          <span>{turn.user}</span>
        </div>
      )}

      {turn.rows.length === 0 ? null : (
        <div className="turn-process" data-open={open || undefined} data-status={turn.status}>
          <button type="button" className="turn-head" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
            <span className="turn-state" data-status={turn.status} />
            <span className="turn-label">{turnLabel(turn)}</span>
            <span className="turn-chevron" data-open={open || undefined}>
              ⌄
            </span>
          </button>
          {open ? (
            <div className="turn-rows">
              {turn.rows.map((row, index) => (
                <ProcessRowView key={index} row={row} />
              ))}
            </div>
          ) : null}
        </div>
      )}

      {turn.answer.map((answer, index) => (
        <div
          className="msg assistant"
          key={`answer-${index}`}
        >
          {/* The two halves of a resumed answer stay separate; one small mark
              says where the interruption happened. */}
          {answer.draft === true && !turn.running ? <div className="msg-tag">⏸ 中断于此</div> : null}
          {answer.resumed === true ? <div className="msg-tag">↳ 续写</div> : null}
          <div className="msg-text">
            <Markdown text={answer.text} />
          </div>
          <div className="msg-foot">
            {/* A running answer has no completion time yet; the clock appears
                once the turn is over and the host has recorded the message. */}
            {!turn.running && answer.time !== undefined ? (
              <time
                className="msg-time"
                dateTime={new Date(answer.time).toISOString()}
                title={new Date(answer.time).toLocaleString()}
              >
                {new Date(answer.time).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}
              </time>
            ) : null}
            <CopyButton text={answer.text} />
          </div>
        </div>
      ))}

      {resumable === true && onResume !== undefined ? (
        <button type="button" className="turn-resume" onClick={onResume}>
          继续写完
        </button>
      ) : null}
    </section>
  );
}

function ProcessRowView({ row }: { row: ProcessRow }) {
  const [open, setOpen] = useState(false);

  if (row.kind === "notice") return <p className="msg notice">{row.text}</p>;
  if (row.kind === "narration") return <p className="turn-narration">{row.text}</p>;

  if (row.kind === "thinking") {
    return (
      <Row icon="◇" tone="think" title="思考" summary={row.summary} expandable open={open} onToggle={() => setOpen((value) => !value)}>
        <pre>{row.text}</pre>
      </Row>
    );
  }

  const status = row.ok === undefined ? "running" : row.ok ? "ok" : "failed";
  const receipt = backgroundReceiptOf(row.preview);
  return (
    <>
    <Row
      icon={GLYPH[status]}
      tone="tool"
      status={status}
      title={toolTitle(row.name)}
      summary={row.summary}
      // A running row opens too: the point of live output is watching it.
      expandable
      open={open}
      onToggle={() => setOpen((value) => !value)}
    >
      <div className="row-section">
        <span className="row-label">输入</span>
        <pre>{JSON.stringify(row.arguments ?? {}, null, 2)}</pre>
      </div>
      {row.output === undefined || row.output === "" ? null : (
        <div className="row-section">
          <span className="row-label">{status === "running" ? "运行时输出" : "运行时输出（尾部）"}</span>
          <pre className="row-live">{row.output}</pre>
        </div>
      )}
      {row.preview === undefined || row.preview === "" ? null : (
        <div className="row-section">
          <span className="row-label">输出</span>
          <pre>{row.preview}</pre>
        </div>
      )}
    </Row>
    {receipt === undefined ? null : (
      <div className="row-background">
        <span>已转到后台</span>
        <code>{receipt.jobId}</code>
      </div>
    )}
    </>
  );
}
