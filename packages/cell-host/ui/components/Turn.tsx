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
  onResume,
  onOpenJob
}: {
  turn: Turn;
  /** The last turn was stopped and can still be continued. */
  resumable?: boolean;
  onResume?: () => void;
  /** Open a background job in the jobs tab. */
  onOpenJob?: (id: string) => void;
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
      {turn.user === undefined && turn.userImages === undefined ? null : (
        <div className="msg user">
          {turn.user === undefined ? null : <span>{turn.user}</span>}
          {turn.userImages === undefined ? null : (
            <span className="msg-images">
              {turn.userImages.map((image) => (
                <img
                  key={"id" in image ? image.id : image.path}
                  className="msg-image"
                  src={
                    "id" in image
                      ? `/api/attachment/${encodeURIComponent(image.id)}`
                      : `/api/raw?path=${encodeURIComponent(image.path)}`
                  }
                  alt="附带的图片"
                  loading="lazy"
                />
              ))}
            </span>
          )}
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
                <ProcessRowView key={index} row={row} onOpenJob={onOpenJob} />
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

function ProcessRowView({ row, onOpenJob }: { row: ProcessRow; onOpenJob?: (id: string) => void }) {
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
      {row.image === undefined ? null : (
        <div className="row-section">
          <span className="row-label">图片</span>
          <img
            className="row-image"
            src={
              "id" in row.image
                ? `/api/attachment/${encodeURIComponent(row.image.id)}`
                : `/api/raw?path=${encodeURIComponent(row.image.path)}`
            }
            alt={row.preview ?? ("id" in row.image ? row.image.mediaType : row.image.path)}
            loading="lazy"
          />
          {row.sourcePath === undefined ? null : <span className="row-caption">来源：{row.sourcePath}</span>}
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
        {onOpenJob === undefined ? null : (
          <button type="button" onClick={() => onOpenJob(receipt.jobId)}>
            查看
          </button>
        )}
      </div>
    )}
    </>
  );
}
