import { useEffect, useMemo, useRef, useState } from "react";
import type { JobOutput, JobStatus, JobSummary } from "../types.js";
import { isJobRunning, jobCounts, jobDetail, jobLabel, jobStatusLabel, sortJobs } from "../jobs.js";

/** How often an expanded, running job re-reads its tail. */
const OUTPUT_POLL_MS = 900;
/** How much output one expanded row keeps on screen; older text is dropped. */
const OUTPUT_TEXT_LIMIT = 64 * 1024;

type Output = { id: string; text: string; bytes: number; truncated: boolean };

/** Same glyph family as the transcript's turn and row states. */
const JOB_GLYPH: Record<JobStatus, string> = {
  running: "◌",
  stopping: "◌",
  exited: "✓",
  stopped: "✗",
  failed: "✗"
};

/**
 * The background-task area: what the host is still running, with the tail of
 * each log. Live output is read only while a row is expanded and the job is
 * still moving; collapsing the row stops the polling.
 */
export function Jobs(props: {
  jobs: JobSummary[];
  /** The jobs tab is visible: only then does live output keep polling. */
  active: boolean;
  /** The shell foreground budget, for the empty state's explanation. */
  foregroundSeconds: number;
  /** Where the reader is now; a job from elsewhere says so on its row. */
  currentSessionId?: string;
  /** Session titles by id, so a row can name its origin instead of an id. */
  sessionTitles?: Record<string, string>;
  /** A job the reader asked to see from the transcript; consumed once. */
  focusId?: string;
  onFocusConsumed?: () => void;
  /** Read one job log tail; the page owns the transport. */
  onJobOutput: (id: string, offset?: number) => Promise<JobOutput>;
  onStop: (id: string) => Promise<void>;
  onClear: () => Promise<void>;
}) {
  const jobs = useMemo(() => sortJobs(props.jobs), [props.jobs]);
  const counts = jobCounts(jobs);
  const [expanded, setExpanded] = useState<string | undefined>(undefined);
  const [output, setOutput] = useState<Output | undefined>(undefined);
  const [now, setNow] = useState(() => Date.now());
  const [stop, setStop] = useState<{ id: string; phase: "armed" | "pending" | "failed" } | undefined>(undefined);
  const [clearArmed, setClearArmed] = useState(false);

  const outputRef = useRef<HTMLPreElement | null>(null);
  const stick = useRef(true);

  const expandedJob = jobs.find((job) => job.id === expanded);
  const expandedRunning = expandedJob === undefined ? false : isJobRunning(expandedJob);

  // The clock only runs while something is moving and the panel is open.
  useEffect(() => {
    if (!props.active || counts.running === 0) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [props.active, counts.running]);

  // Opening a job from the transcript selects it once; the shell owns the
  // focus value and clears it after this effect has consumed it.
  useEffect(() => {
    if (props.focusId === undefined) return;
    setExpanded(props.focusId);
    stick.current = true;
    props.onFocusConsumed?.();
  }, [props.focusId]);

  // A row that left the roster (cleared, evicted) folds its panel.
  useEffect(() => {
    if (expanded !== undefined && !jobs.some((job) => job.id === expanded)) {
      setExpanded(undefined);
      setOutput(undefined);
    }
  }, [jobs, expanded]);

  useEffect(() => {
    if (!props.active || expanded === undefined) {
      return;
    }
    let alive = true;
    let timer: number | undefined;
    /** Where the next read starts; `undefined` until the tail was read once. */
    let at: number | undefined;
    let text = "";
    let truncated = false;
    const load = async (): Promise<void> => {
      const body = await props.onJobOutput(expanded, at).catch(() => undefined);
      if (!alive || body === undefined) return;
      if (at === undefined || body.bytes < at) {
        // First look, or the log was replaced under us: take the tail whole.
        text = body.text;
        truncated = body.truncated;
      } else {
        // Only what was written since the last read crosses the wire; a log
        // nobody appended to costs one empty answer.
        if (body.next === at) return;
        text += body.text;
        if (text.length > OUTPUT_TEXT_LIMIT) {
          text = text.slice(text.length - OUTPUT_TEXT_LIMIT);
          truncated = true;
        }
      }
      at = body.next;
      setOutput({ id: expanded, text, bytes: body.bytes, truncated });
    };
    void load();
    if (expandedRunning) timer = window.setInterval(() => void load(), OUTPUT_POLL_MS);
    return () => {
      alive = false;
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [props.active, expanded, expandedRunning]);

  // Follow the tail only while the reader is already at the bottom.
  useEffect(() => {
    const element = outputRef.current;
    if (element !== null && stick.current) element.scrollTop = element.scrollHeight;
  }, [output?.text]);

  // A confirmation stays armed until the reader confirms, cancels by pressing
  // the same control again, or the row stops being stoppable. Time alone never
  // changes what a click means.
  // A row that stopped being stoppable has no armed control left to describe.
  useEffect(() => {
    if (stop === undefined) return;
    const job = jobs.find((entry) => entry.id === stop.id);
    if (job === undefined || !isJobRunning(job)) setStop(undefined);
  }, [jobs, stop]);

  const toggle = (id: string): void => {
    stick.current = true;
    setExpanded((current) => (current === id ? undefined : id));
  };

  const pressStop = async (id: string): Promise<void> => {
    if (stop?.id !== id || stop.phase !== "armed") {
      setStop({ id, phase: "armed" });
      return;
    }
    setStop({ id, phase: "pending" });
    try {
      await props.onStop(id);
      setStop(undefined);
    } catch {
      setStop({ id, phase: "failed" });
    }
  };

  const pressClear = async (): Promise<void> => {
    if (!clearArmed) {
      setClearArmed(true);
      return;
    }
    setClearArmed(false);
    await props.onClear().catch(() => undefined);
  };

  if (jobs.length === 0) {
    return (
      <div className="jobs">
        <p className="jobs-empty">
          没有后台任务。命令在前台超过 {props.foregroundSeconds} 秒会自动转到这里。
        </p>
      </div>
    );
  }

  const renderJob = (job: JobSummary) => {
    const running = isJobRunning(job);
    const open = expanded === job.id;
    const label = job.label ?? jobLabel(job.command);
    // A label that is the whole command would only repeat itself on the next line.
    const showCommand = job.command.trim() !== "" && job.command.trim() !== label;
    const source =
      props.currentSessionId === undefined || job.sessionId === props.currentSessionId
        ? undefined
        : props.sessionTitles?.[job.sessionId] ?? "其它会话";
    const stopLabel =
      stop?.id === job.id
        ? stop.phase === "armed"
          ? "确认停止"
          : stop.phase === "failed"
            ? "重试停止"
            : "停止中"
        : "停止";
    return (
      <li key={job.id} className="job" data-status={job.status}>
        <div className="job-line">
          <button
            type="button"
            className="job-main"
            aria-expanded={open}
            aria-label={`${open ? "收起" : "展开"} ${label} 的输出`}
            onClick={() => toggle(job.id)}
          >
            <span className="job-headline">
              <span className="job-dot" aria-hidden>
                {JOB_GLYPH[job.status] ?? "◌"}
              </span>
              <span className="job-label" title={job.command}>
                {label}
              </span>
              {job.origin === "shell" ? <span className="job-tag">自动</span> : null}
              <span className="job-detail" title={jobStatusLabel(job.status)}>
                {jobDetail(job, now)}
              </span>
              <span className="job-chevron" data-open={open || undefined} aria-hidden>
                ⌄
              </span>
            </span>
            {showCommand ? <span className="job-command">{job.command}</span> : null}
            {source === undefined ? null : <span className="job-source">会话 {source}</span>}
          </button>
          {running ? (
            <button
              type="button"
              className="job-stop"
              data-phase={stop?.id === job.id ? stop.phase : undefined}
              disabled={stop?.id === job.id && stop.phase === "pending"}
              onClick={() => void pressStop(job.id)}
            >
              {stopLabel}
            </button>
          ) : null}
        </div>
        {open ? (
          <div className="job-output">
            <div className="job-full">
              <span className="row-label">命令</span>
              <pre className="job-command-full">{job.command}</pre>
              <span className="job-id">{job.id}</span>
            </div>
            {output?.id === job.id && output.truncated ? (
              <p className="job-gap">只显示日志末尾，较早的输出已经不在这个面板里。</p>
            ) : null}
            <pre
              ref={outputRef}
              className="job-log"
              onScroll={(event) => {
                const element = event.currentTarget;
                stick.current = element.scrollHeight - element.scrollTop - element.clientHeight < 8;
              }}
            >
              {output?.id === job.id ? output.text : ""}
            </pre>
            {output?.id === job.id && output.text === "" ? <p className="job-gap">（还没有输出）</p> : null}
          </div>
        ) : null}
      </li>
    );
  };

  const live = jobs.filter((job) => isJobRunning(job));
  const settled = jobs.filter((job) => !isJobRunning(job));

  return (
    <div className="jobs">
      <div className="jobs-head">
        <span>
          {counts.running > 0 ? `${counts.running} 个进行中` : "没有进行中的任务"}
          {counts.settled > 0 ? `，已结束 ${counts.settled}` : ""}
        </span>
        {settled.length > 0 ? (
          <button type="button" className="jobs-clear" data-armed={clearArmed || undefined} onClick={() => void pressClear()}>
            {clearArmed ? "确认清空（删日志）" : "清空已结束"}
          </button>
        ) : null}
      </div>
      <ul className="jobs-list">
        {live.length > 0 ? <li className="jobs-section">进行中</li> : null}
        {live.map(renderJob)}
        {settled.length > 0 ? <li className="jobs-section">已结束</li> : null}
        {settled.map(renderJob)}
      </ul>
    </div>
  );
}
