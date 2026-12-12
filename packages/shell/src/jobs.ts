/**
 * Pure helpers for the background-task view: ordering, counts, duration copy.
 * Kept out of the component so the same rules can be tested without a DOM.
 */
import type { JobStatus, JobSummary } from "./types.js";

export function isJobRunning(job: JobSummary): boolean {
  return job.status === "running" || job.status === "stopping";
}

/** Running first in start order, then finished newest-first. */
export function sortJobs(jobs: readonly JobSummary[]): JobSummary[] {
  return [...jobs].sort((left, right) => {
    const liveLeft = isJobRunning(left);
    const liveRight = isJobRunning(right);
    if (liveLeft !== liveRight) return liveLeft ? -1 : 1;
    if (liveLeft) return left.startedAt - right.startedAt;
    return (right.endedAt ?? right.startedAt) - (left.endedAt ?? left.startedAt);
  });
}

export function jobCounts(jobs: readonly JobSummary[]): { running: number; settled: number } {
  let running = 0;
  let settled = 0;
  for (const job of jobs) {
    if (isJobRunning(job)) running += 1;
    else settled += 1;
  }
  return { running, settled };
}

/** `mm:ss`, or `h:mm:ss` once an hour is behind it. */
export function formatJobDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  const two = (value: number): string => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${two(minutes)}:${two(seconds)}` : `${two(minutes)}:${two(seconds)}`;
}

/** How much of a command a task row uses as its own name. */
export const JOB_LABEL_MAX = 40;

/** Setup lines that say how a script runs, not what it does. */
const SETUP_LINE =
  /^(?:set\s+-[^&;]*|export\s+[A-Za-z_][A-Za-z0-9_]*=.*|cd(?:\s+[^&;]+)?\s*(?:&&|;)?|#!.*|#.*)$/;
/** A `cd <path> &&` prefix on an otherwise meaningful line. */
const CD_PREFIX = /^cd\s+(?:"[^"]*"|'[^']*'|[^&;]+?)\s*(?:&&|;)\s*/;

function truncateLabel(text: string): string {
  return text.length > JOB_LABEL_MAX ? `${text.slice(0, JOB_LABEL_MAX - 1)}…` : text;
}

/**
 * A short name for a command: first line that says what it does, skipping setup
 * lines and `cd … &&` prefixes. The row still shows the full command; this only
 * keeps the one-line identity meaningful.
 */
export function jobLabel(command: string): string {
  const lines = command
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");

  for (const line of lines) {
    if (SETUP_LINE.test(line)) continue;
    let candidate = line;
    for (;;) {
      const next = candidate.replace(CD_PREFIX, "");
      if (next === candidate) break;
      candidate = next.trim();
    }
    if (candidate !== "") return truncateLabel(candidate);
  }

  return truncateLabel(lines[0] ?? command.trim());
}

export function jobStatusLabel(status: JobStatus): string {
  switch (status) {
    case "running":
      return "运行中";
    case "stopping":
      return "正在停止";
    case "exited":
      return "已结束";
    case "stopped":
      return "已停止";
    case "failed":
      return "启动失败";
    default:
      return status;
  }
}

/** The line under the command: exit fact for settled jobs, elapsed for live ones. */
export function jobDetail(job: JobSummary, now: number): string {
  if (isJobRunning(job)) return formatJobDuration(now - job.startedAt);
  const duration = formatJobDuration((job.endedAt ?? job.startedAt) - job.startedAt);
  if (job.signal !== undefined && job.signal !== null) return `${job.signal} · ${duration}`;
  if (job.exitCode !== undefined) return `退出 ${job.exitCode} · ${duration}`;
  return duration;
}
