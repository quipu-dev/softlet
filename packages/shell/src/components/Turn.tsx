import { useEffect, useMemo, useState } from "react";
import {
  backgroundReceiptOf,
  formatElapsed,
  toolTitle,
  turnLabelEntries,
  type TurnLabelPart,
  type ProcessRow,
  type ToolRow,
  type Turn
} from "../transcript.js";
import { toolViewOf, type ToolSection } from "../tool-view.js";
import { useCollapseAnchor } from "../hooks/useCollapseAnchor.js";
import { useStoredOpen } from "../hooks/useStoredOpen.js";
import { CopyButton } from "./CopyButton.js";
import { Markdown } from "./Markdown.js";
import { Row } from "./Row.js";

const GLYPH = { running: "◌", ok: "✓", failed: "✗" } as const;

/** One symbol family for a turn's state too: same glyphs as its rows. */
const TURN_GLYPH: Record<string, string> = {
  running: GLYPH.running,
  pending: GLYPH.running,
  stopped: GLYPH.failed,
  failed: GLYPH.failed,
  done: GLYPH.ok
};

/** Running turns stay open; a completed turn folds back to its summary line. */
/** What the turn shows, grouped for rendering: process blocks, sentences, answers. */
type Group =
  | { kind: "rows"; rows: ProcessRow[] }
  | { kind: "said"; text: string }
  | { kind: "answer"; block: { text: string; time?: number; draft?: boolean; resumed?: boolean } };

/**
 * Consecutive rows collect into one process block; any bubble — the model
 * saying something mid-turn, or the reader interrupting — ends that block and
 * the next stretch of work opens a new one. One rule for both voices, so the
 * transcript never has to guess where a sentence belongs, and words that were
 * a bubble while streaming stay a bubble afterwards.
 */
function groupsOf(turn: Turn): Group[] {
  const groups: Group[] = [];
  for (const piece of turn.pieces) {
    if (piece.kind === "answer") {
      groups.push({ kind: "answer", block: piece.block });
      continue;
    }
    if (piece.kind === "said") {
      groups.push({ kind: "said", text: piece.text });
      continue;
    }
    const tail = groups.at(-1);
    if (tail?.kind === "rows") tail.rows.push(piece.row);
    else groups.push({ kind: "rows", rows: [piece.row] });
  }
  return groups;
}

export function TurnView({
  turn,
  viewKey,
  working = false,
  resumable,
  onResume,
  onOpenJob
}: {
  turn: Turn;
  /** Stable identity of this turn's rows: session + turn index. */
  viewKey: string;
  /** The host has confirmed this turn is still running; drives the live clock. */
  working?: boolean;
  /** The last turn was stopped and can still be continued. */
  resumable?: boolean;
  onResume?: () => void;
  /** Open a background job in the jobs tab. */
  onOpenJob?: (id: string) => void;
}) {
  const groups = groupsOf(turn);
  const lastRows = groups.reduce((at, group, index) => (group.kind === "rows" ? index : at), -1);
  // The clock belongs under the work that is still happening: inside the last
  // process block when that block is the last thing on screen, otherwise as its
  // own line beneath the bubble that follows it. A turn that has only spoken so
  // far has no process area at all — no empty header, just the clock.
  const clockBelow = working && (groups.length === 0 || lastRows !== groups.length - 1);
  let block = 0;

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

      {groups.map((group, index) => {
        if (group.kind === "answer") {
          const answer = group.block;
          return (
            <div className="msg assistant" key={`answer-${index}`}>
              {/* The two halves of a resumed answer stay separate; one small
                  mark says where the interruption happened. */}
              {answer.draft === true && !turn.running ? <div className="msg-tag">⏸ 中断于此</div> : null}
              {answer.resumed === true ? <div className="msg-tag">↳ 续写</div> : null}
              <div className="msg-text">
                <Markdown text={answer.text} />
              </div>
              <div className="msg-foot">
                {/* A running answer has no completion time yet; the clock
                    appears once the turn is over and the host has recorded it. */}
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
          );
        }
        if (group.kind === "said") {
          return (
            <div className="msg user" key={`said-${index}`}>
              <div className="msg-tag">插话</div>
              <span>{group.text}</span>
            </div>
          );
        }
        const first = block === 0;
        block += 1;
        return (
          <ProcessBlock
            key={`block-${index}`}
            viewKey={`${viewKey}:b${index}`}
            turn={turn}
            rows={group.rows}
            first={first}
            clock={working && !clockBelow && index === lastRows}
            onOpenJob={onOpenJob}
          />
        );
      })}

      {/* Delivered but not carried by a request: it belongs under the answer
          rather than inside work it did not influence. While the turn is still
          running a later request may still take it. */}
      {turn.unread.map((said, index) => (
        <div className="msg user" key={`unread-${index}`}>
          <div className="msg-tag">{turn.running ? "插话（等待模型读到）" : "插话（本轮未读到）"}</div>
          <span>{said.text}</span>
        </div>
      ))}

      {clockBelow ? <RunningClock startedAt={turn.startedAt} /> : null}

      {resumable === true && onResume !== undefined ? (
        <button type="button" className="turn-resume" onClick={onResume}>
          继续写完
        </button>
      ) : null}
    </section>
  );
}

/** A block follows the turn's lifecycle until the reader takes it over. */
export function processBlockOpen(turn: Pick<Turn, "status">, choice: boolean | undefined): boolean {
  if (choice !== undefined) return choice;
  return turn.status === "running" || turn.status === "pending";
}

/**
 * One process block. The first carries the turn's state, duration and size of
 * the work; a block opened by an interjection says only 「继续」 — the numbers
 * belong to the turn, not to a stretch of it.
 */
function ProcessBlock({
  turn,
  viewKey,
  rows,
  first,
  clock = false,
  onOpenJob
}: {
  turn: Turn;
  viewKey: string;
  rows: ProcessRow[];
  first: boolean;
  clock?: boolean;
  onOpenJob?: (id: string) => void;
}) {
  /** Undefined means "follow the turn"; a click pins this block from then on. */
  const [choice, setChoice] = useStoredOpen(viewKey);
  const open = processBlockOpen(turn, choice);
  const anchor = useCollapseAnchor(open);

  const labelParts: TurnLabelPart[] = first
    ? turn.loadOnly
      ? [
          { text: "上下文装载", kind: "state" },
          { text: `${rows.length} 块`, kind: "steps" }
        ]
      : turnLabelEntries(turn)
    : [{ text: "继续", kind: "state" }];

  return (
    <div className="turn-process" data-open={open || undefined} data-status={turn.status}>
      <button
        type="button"
        ref={anchor.head}
        className="turn-head"
        aria-expanded={open}
        onClick={() => {
          anchor.take();
          setChoice(!open);
        }}
      >
        {/* A turn that only carries the loaded context has no run to report:
            no status dot, no duration, no step count. */}
        {first && !turn.loadOnly ? (
          <span className="turn-state" data-status={turn.status} aria-hidden>
            {TURN_GLYPH[turn.status] ?? GLYPH.running}
          </span>
        ) : null}
        <span className="turn-label">
          {labelParts.map((part, index) => (
            <span className="turn-label-part" data-kind={part.kind} key={`${part.text}-${index}`}>
              {part.text}
            </span>
          ))}
        </span>
        <span className="turn-chevron" data-open={open || undefined}>
          ⌄
        </span>
      </button>
      {open && rows.length > 0 ? (
        <div className="turn-rows">
          {rows.map((row, index) => (
            <ProcessRowView key={index} viewKey={`${viewKey}:r${index}`} row={row} onOpenJob={onOpenJob} />
          ))}
        </div>
      ) : null}
      {clock ? <RunningClock startedAt={turn.startedAt} /> : null}
    </div>
  );
}

/**
 * One context block the model read: what it is, and the exact text that was
 * sent. Always visible — it is not process chatter to fold away.
 */
function ContextRowView({ row, viewKey }: { row: Extract<ProcessRow, { kind: "context" }>; viewKey: string }) {
  const [storedOpen, setStoredOpen] = useStoredOpen(viewKey);
  const open = storedOpen === true;
  return (
    <Row
      icon="▤"
      tone="think"
      title={row.title}
      summary={row.summary}
      meta={
        row.time === undefined
          ? undefined
          : new Date(row.time).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
      }
      expandable
      open={open}
      onToggle={() => setStoredOpen(!open)}
    >
      <pre className="context-text">{row.text}</pre>
    </Row>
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

function ProcessRowView({
  row,
  viewKey,
  onOpenJob
}: {
  row: ProcessRow;
  viewKey: string;
  onOpenJob?: (id: string) => void;
}) {
  const [storedOpen, setStoredOpen] = useStoredOpen(viewKey);
  const open = storedOpen === true;

  if (row.kind === "notice") return <p className="msg notice">{row.text}</p>;

  if (row.kind === "context") return <ContextRowView row={row} viewKey={viewKey} />;


  if (row.kind === "thinking") {
    return (
      <Row icon="◇" tone="think" title="思考" summary={row.summary} expandable open={open} onToggle={() => setStoredOpen(!open)}>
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
      onToggle={() => setStoredOpen(!open)}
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
      <p className="row-meta row-meta-fact">
        <span className="row-meta-label">{section.label}</span>
        <span className="row-meta-text">{section.text}</span>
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
