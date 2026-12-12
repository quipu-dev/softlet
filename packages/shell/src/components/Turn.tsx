import { useEffect, useMemo, useRef, useState } from "react";
import {
  backgroundReceiptOf,
  formatElapsed,
  toolTitle,
  turnLabel,
  type ProcessRow,
  type ToolRow,
  type Turn
} from "../transcript.js";
import { toolViewOf, type ToolSection } from "../tool-view.js";
import { useCollapseAnchor } from "../hooks/useCollapseAnchor.js";
import { CopyButton } from "./CopyButton.js";
import { Markdown } from "./Markdown.js";
import { Row } from "./Row.js";

const GLYPH = { running: "◌", ok: "✓", failed: "✗" } as const;

/** Running turns stay open; a completed turn folds back to its summary line. */
export function TurnView({
  turn,
  working = false,
  resumable,
  onResume,
  onOpenJob
}: {
  turn: Turn;
  /** The host has confirmed this turn is still running; drives the live clock. */
  working?: boolean;
  /** The last turn was stopped and can still be continued. */
  resumable?: boolean;
  onResume?: () => void;
  /** Open a background job in the jobs tab. */
  onOpenJob?: (id: string) => void;
}) {
  const [open, setOpen] = useState(turn.running);
  const anchor = useCollapseAnchor(open);
  const wasRunning = useRef(turn.running);
  /** An opening turn has no rows yet; the clock still needs a home. */
  const process = turn.rows.length > 0 || working;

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

      {process ? (
        <div className="turn-process" data-open={open || undefined} data-status={turn.status}>
          <button
            type="button"
            ref={anchor.head}
            className="turn-head"
            aria-expanded={open}
            onClick={() => {
              anchor.fold();
              setOpen((value) => !value);
            }}
          >
            <span className="turn-state" data-status={turn.status} />
            <span className="turn-label">{turnLabel(turn)}</span>
            <span className="turn-chevron" data-open={open || undefined}>
              ⌄
            </span>
          </button>
          {open && turn.rows.length > 0 ? (
            <div className="turn-rows">
              {turn.rows.map((row, index) => (
                <ProcessRowView key={index} row={row} onOpenJob={onOpenJob} />
              ))}
            </div>
          ) : null}
          {working ? <RunningClock startedAt={turn.startedAt} /> : null}
        </div>
      ) : null}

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

/**
 * Live elapsed time under the process rows. It owns its timer so a tick only
 * re-renders this line, not the transcript; it unmounts when the turn ends.
 */
function RunningClock({ startedAt }: { startedAt?: number }) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (startedAt === undefined) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);

  const elapsed = startedAt === undefined ? undefined : formatElapsed(now - startedAt);
  return (
    <div
      className="turn-clock"
      role="timer"
      aria-label={elapsed === undefined ? "模型正在工作" : `模型正在工作，已用时 ${elapsed}`}
    >
      <span className="turn-clock-dot" aria-hidden />
      <span className="turn-clock-time">{elapsed === undefined ? "模型正在工作" : `已工作 ${elapsed}`}</span>
      <span className="turn-clock-dots" aria-hidden>
        ···
      </span>
    </div>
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
      <ToolBody row={row} />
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

/**
 * The expanded body of a tool row, split by what the data means rather than by
 * the shape it was stored in. It mounts only while the row is open, so the JSON
 * parse and the raw copy are paid only when someone asks for them.
 */
function ToolBody({ row }: { row: ToolRow }) {
  const view = useMemo(
    () =>
      toolViewOf({
        name: row.name,
        arguments: row.arguments,
        ...(row.preview === undefined ? {} : { preview: row.preview }),
        ...(row.ok === undefined ? {} : { ok: row.ok })
      }),
    [row.name, row.arguments, row.preview, row.ok]
  );
  // Live output is a tail of mixed stdout/stderr and is not recorded; a result
  // is authoritative, so the two are never shown side by side.
  const live = row.preview === undefined || row.preview === "" ? row.output : undefined;

  return (
    <>
      {view.input.map((section, index) => (
        <SectionView key={`in-${index}`} section={section} />
      ))}
      {live === undefined || live === "" ? null : (
        <div className="row-section">
          <span className="row-label">运行时输出（尾部）</span>
          <pre className="row-live">{live}</pre>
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
      {view.output.map((section, index) => (
        <SectionView key={`out-${index}`} section={section} />
      ))}
      {view.raw === "" ? null : (
        <details className="row-raw">
          <summary>原始数据</summary>
          <pre>{view.raw}</pre>
        </details>
      )}
    </>
  );
}

function SectionView({ section }: { section: ToolSection }) {
  if (section.kind === "meta") {
    return (
      <p className="row-meta">
        {section.label} · {section.text}
      </p>
    );
  }

  return (
    <div className="row-section">
      <span className="row-label">{section.label}</span>
      <pre className={section.kind === "code" ? "row-code" : undefined} data-tone={section.tone}>
        {section.text}
      </pre>
    </div>
  );
}
