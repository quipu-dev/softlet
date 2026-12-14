/**
 * Background processes owned by the host, not by one run.
 *
 * A shell command or `job start` outlives the turn that began it: the tool
 * returns a receipt with the job id, the process keeps writing to its log, and
 * the page reads the same roster through `/api/jobs`. The registry is in
 * memory; logs survive on disk until a job is discarded or cleared.
 *
 * A job that finishes inside its foreground budget is an implementation detail:
 * `visible: false` keeps it out of the roster, and the shell tool discards it
 * after using its output. Only promoted jobs and explicit `job start` jobs are
 * listed.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";

/** Concurrent processes; finished rows do not hold a slot. */
export const MAX_RUNNING_JOBS = 8;
/** How much of a model-supplied name the roster keeps. */
export const MAX_JOB_LABEL = 40;
/** Finished rows kept in the roster before the oldest is evicted. */
export const MAX_FINISHED_JOBS = 20;
/** How much of a job log the model reads in one result. */
export const JOB_TAIL_BYTES = 8 * 1024;
/** How much of a job log the page fetches in one poll. */
export const JOB_OUTPUT_BYTES = 64 * 1024;

export type JobOrigin = "job" | "shell";
export type JobStatus = "running" | "stopping" | "exited" | "stopped" | "failed";

export type JobSummary = {
  id: string;
  command: string;
  /** A name the model gave the task; the page falls back to the command. */
  label?: string;
  origin: JobOrigin;
  sessionId: string;
  turnId?: string;
  status: JobStatus;
  pid: number | null;
  startedAt: number;
  endedAt?: number;
  exitCode?: number;
  signal?: string | null;
  bytes: number;
  /** Explicit jobs are listed from the start; shell jobs only after promotion. */
  visible: boolean;
};

export type JobTail = { tail: string; bytes: number; truncated: boolean };

export type JobOutput = {
  /** Byte offset this response starts at. */
  offset: number;
  /** Byte offset after the returned text. */
  next: number;
  bytes: number;
  text: string;
  truncated: boolean;
};

export type JobWait = {
  job: JobSummary;
  settled: boolean;
  aborted: boolean;
  waitedMs: number;
  tail: string;
  bytes: number;
};

type Channel = "stdout" | "stderr";
type Listener = (chunk: Buffer, channel: Channel) => void;

type Job = JobSummary & {
  child: ChildProcess;
  logPath: string;
  fd: number;
  listeners: Set<Listener>;
  waiters: Set<() => void>;
  settled: boolean;
  exitPromise: Promise<void>;
  resolveExit: () => void;
  killTimer?: NodeJS.Timeout;
};

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

export class JobService {
  readonly #root: string;
  readonly #dir: string;
  readonly #jobs = new Map<string, Job>();
  #sequence = 0;
  #stopping = false;

  readonly #onSettled?: (job: JobSummary) => void;

  constructor(options: { root: string; onSettled?: (job: JobSummary) => void }) {
    this.#root = options.root;
    this.#dir = join(options.root, ".softlet", "jobs");
    this.#onSettled = options.onSettled;
  }

  start(
    command: string,
    options: { sessionId: string; origin: JobOrigin; visible: boolean; turnId?: string; label?: string }
  ): JobSummary {
    if (this.#stopping) throw new Error("shutting_down");
    if (command.trim() === "") throw new Error("command_required");
    this.#evictFinished();
    if (this.runningCount() >= MAX_RUNNING_JOBS) {
      throw new Error(`too_many_jobs: ${this.runningCount()}`);
    }

    mkdirSync(this.#dir, { recursive: true });
    this.#sequence += 1;
    const id = `job-${Date.now().toString(36)}-${this.#sequence}`;
    const logPath = join(this.#dir, `${id}.log`);
    // Create it before spawning: `read` may arrive before the command writes.
    closeSync(openSync(logPath, "a"));
    const fd = openSync(logPath, "a");

    let resolveExit = (): void => undefined;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    const child = spawn(command, {
      cwd: this.#root,
      shell: "/bin/bash",
      // Its own group, so the whole pipeline can be stopped at once.
      detached: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const job: Job = {
      id,
      command,
      ...(options.label === undefined ? {} : { label: options.label }),
      origin: options.origin,
      sessionId: options.sessionId,
      ...(options.turnId === undefined ? {} : { turnId: options.turnId }),
      status: "running",
      pid: child.pid ?? null,
      startedAt: Date.now(),
      bytes: 0,
      visible: options.visible,
      child,
      logPath,
      fd,
      listeners: new Set(),
      waiters: new Set(),
      settled: false,
      exitPromise,
      resolveExit
    };
    this.#jobs.set(id, job);

    const forward = (channel: Channel) => (chunk: Buffer | string) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      job.bytes += buffer.length;
      try {
        writeSync(job.fd, buffer);
      } catch {
        // The file was removed under us; the job keeps running.
      }
      for (const listener of job.listeners) listener(buffer, channel);
    };
    child.stdout?.on("data", forward("stdout"));
    child.stderr?.on("data", forward("stderr"));
    child.on("error", () => this.#settle(job, "failed", 1, null));
    // `close` rather than `exit`: the stdio streams must have drained, or the
    // tail of a fast command can be missing when the tool reads it.
    child.on("close", (code, signal) => {
      this.#settle(job, "exited", code ?? (signal === null ? 0 : 128), signal);
    });

    return this.#summary(job);
  }

  summary(id: string, sessionId?: string): JobSummary {
    return this.#summary(this.#require(id, sessionId));
  }

  /** Every listed job, optionally only one session's. Hidden shell jobs stay out. */
  list(options: { sessionId?: string } = {}): JobSummary[] {
    const out: JobSummary[] = [];
    for (const job of this.#jobs.values()) {
      if (!job.visible) continue;
      if (options.sessionId !== undefined && job.sessionId !== options.sessionId) continue;
      out.push(this.#summary(job));
    }
    return out.sort((left, right) => left.startedAt - right.startedAt);
  }

  /** The log path, for a shell result that had to keep its full output. */
  logPath(id: string): string {
    return this.#require(id).logPath;
  }

  isSettled(id: string): boolean {
    return this.#require(id).settled;
  }

  /** Resolves when the process exits; never rejects. */
  exitOf(id: string): Promise<void> {
    return this.#require(id).exitPromise;
  }

  attach(id: string, listener: Listener): () => void {
    const job = this.#require(id);
    job.listeners.add(listener);
    return () => {
      job.listeners.delete(listener);
    };
  }

  /** Make a shell job visible in the roster after it outlives its foreground budget. */
  promote(id: string): void {
    const job = this.#require(id);
    if (job.visible) return;
    job.visible = true;
    this.#evictFinished();
  }

  /**
   * Remove a hidden job after its output has been consumed. `keepLog` is for a
   * truncation spill the result points at; otherwise the file goes with it.
   */
  discard(id: string, options: { keepLog?: boolean } = {}): void {
    const job = this.#jobs.get(id);
    if (job === undefined) return;
    if (!job.settled) {
      // Never leave an orphan behind: callers discard only after waiting.
      signalGroup(job.child, "SIGKILL");
      return;
    }
    this.#jobs.delete(id);
    if (options.keepLog !== true) {
      try {
        rmSync(job.logPath, { force: true });
      } catch {
        // already gone
      }
    }
  }

  readTail(id: string, maxBytes = JOB_TAIL_BYTES): JobTail {
    const job = this.#require(id);
    let size = 0;
    try {
      size = statSync(job.logPath).size;
    } catch {
      return { tail: "", bytes: job.bytes, truncated: false };
    }
    const start = Math.max(0, size - Math.max(0, maxBytes));
    const buffer = Buffer.alloc(size - start);
    if (buffer.length > 0) {
      const fd = openSync(job.logPath, "r");
      try {
        readSync(fd, buffer, 0, buffer.length, start);
      } finally {
        closeSync(fd);
      }
    }
    return { tail: new TextDecoder().decode(buffer), bytes: size, truncated: start > 0 };
  }

  output(id: string, offset?: number): JobOutput {
    const job = this.#require(id);
    const size = existsSync(job.logPath) ? statSync(job.logPath).size : 0;
    const start = offset === undefined ? Math.max(0, size - JOB_OUTPUT_BYTES) : Math.min(Math.max(0, offset), size);
    const end = Math.min(size, start + JOB_OUTPUT_BYTES);
    const buffer = Buffer.alloc(Math.max(0, end - start));
    if (buffer.length > 0) {
      const fd = openSync(job.logPath, "r");
      try {
        readSync(fd, buffer, 0, buffer.length, start);
      } finally {
        closeSync(fd);
      }
    }
    return {
      offset: start,
      next: end,
      bytes: size,
      text: new TextDecoder().decode(buffer),
      truncated: start > 0
    };
  }

  /**
   * Wait for a job to settle, a deadline, or an abort. A timeout is not an
   * error: the caller decides whether to wait again or do something else.
   */
  async wait(id: string, timeoutMs: number, sessionId?: string, signal?: AbortSignal): Promise<JobWait> {
    const job = this.#require(id, sessionId);
    const started = Date.now();
    const elapsed = (): number => Date.now() - started;
    const outcome = async (): Promise<"settled" | "timeout" | "aborted"> => {
      if (job.settled) return "settled";
      if (signal?.aborted === true) return "aborted";
      if (timeoutMs <= 0) return "timeout";
      return new Promise((resolve) => {
        let timer: NodeJS.Timeout | undefined;
        const onAbort = (): void => {
          if (timer !== undefined) clearTimeout(timer);
          job.waiters.delete(wake);
          resolve("aborted");
        };
        const wake = (): void => {
          if (timer !== undefined) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve("settled");
        };
        timer = setTimeout(() => {
          job.waiters.delete(wake);
          signal?.removeEventListener("abort", onAbort);
          resolve("timeout");
        }, timeoutMs);
        job.waiters.add(wake);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    };

    const state = await outcome();
    const tail = this.readTail(id);
    return {
      job: this.#summary(job),
      settled: job.settled,
      aborted: state === "aborted",
      waitedMs: elapsed(),
      tail: tail.tail,
      bytes: tail.bytes
    };
  }

  stop(id: string, sessionId?: string): { id: string; stopped: boolean; status: JobStatus } {
    const job = this.#require(id, sessionId);
    if (job.status !== "running") return { id, stopped: false, status: job.status };
    job.status = "stopping";
    signalGroup(job.child, "SIGTERM");
    job.killTimer = setTimeout(() => {
      if (!job.settled) signalGroup(job.child, "SIGKILL");
    }, 1000);
    job.killTimer.unref();
    return { id, stopped: true, status: "stopping" };
  }

  /** Hide finished jobs and delete their logs; running jobs are untouched. */
  clearFinished(): number {
    let cleared = 0;
    for (const job of [...this.#jobs.values()]) {
      if (!job.visible || !job.settled) continue;
      this.#remove(job);
      cleared += 1;
    }
    return cleared;
  }

  runningCount(): number {
    let count = 0;
    for (const job of this.#jobs.values()) {
      if (job.status === "running" || job.status === "stopping") count += 1;
    }
    return count;
  }

  /** Stop every process this generation started. Called on restart and exit. */
  async shutdown(): Promise<void> {
    this.#stopping = true;
    const running = [...this.#jobs.values()].filter(
      (job) => job.status === "running" || job.status === "stopping"
    );
    for (const job of running) {
      if (job.status === "running") {
        job.status = "stopping";
        signalGroup(job.child, "SIGTERM");
      }
    }
    await Promise.race([
      Promise.all(running.map((job) => job.exitPromise)),
      new Promise<void>((done) => setTimeout(done, 1500).unref())
    ]);
    for (const job of running) {
      if (!job.settled) signalGroup(job.child, "SIGKILL");
    }
    await Promise.race([
      Promise.all(running.map((job) => job.exitPromise)),
      new Promise<void>((done) => setTimeout(done, 500).unref())
    ]);
  }

  #require(id: string, sessionId?: string): Job {
    const job = this.#jobs.get(id);
    if (job === undefined || (sessionId !== undefined && job.sessionId !== sessionId)) {
      throw new Error(`unknown_job: ${id}`);
    }
    return job;
  }

  #summary(job: Job): JobSummary {
    return {
      id: job.id,
      command: job.command,
      ...(job.label === undefined ? {} : { label: job.label }),
      origin: job.origin,
      sessionId: job.sessionId,
      ...(job.turnId === undefined ? {} : { turnId: job.turnId }),
      status: job.status,
      pid: job.pid,
      startedAt: job.startedAt,
      ...(job.endedAt === undefined ? {} : { endedAt: job.endedAt }),
      ...(job.exitCode === undefined ? {} : { exitCode: job.exitCode }),
      ...(job.signal === undefined ? {} : { signal: job.signal }),
      bytes: job.bytes,
      visible: job.visible
    };
  }

  #settle(job: Job, status: JobStatus, exitCode: number, signal: NodeJS.Signals | null): void {
    if (job.settled) return;
    // A waiter is about to receive this result as a tool result; announcing it
    // as well would say the same thing twice.
    const awaited = job.waiters.size > 0;
    job.settled = true;
    job.status = job.status === "stopping" ? "stopped" : status;
    job.exitCode = exitCode;
    job.signal = signal;
    job.endedAt = Date.now();
    if (job.killTimer !== undefined) clearTimeout(job.killTimer);
    try {
      closeSync(job.fd);
    } catch {
      // already closed
    }
    job.listeners.clear();
    for (const wake of job.waiters) wake();
    job.waiters.clear();
    job.resolveExit();
    // A hidden shell is an implementation detail the model is still blocked on,
    // and a waited-for job answers through the wait. Everything else is news the
    // owning session has not necessarily seen: the turn that started it may be
    // over by now.
    if (awaited || !job.visible) return;
    try {
      this.#onSettled?.(this.#summary(job));
    } catch {
      // Announcing a completion must never break the settlement itself.
    }
  }

  #remove(job: Job): void {
    this.#jobs.delete(job.id);
    try {
      rmSync(job.logPath, { force: true });
    } catch {
      // already gone
    }
  }

  /** Keep the finished tail bounded without touching running jobs. */
  #evictFinished(): void {
    const finished = [...this.#jobs.values()].filter((job) => job.visible && job.settled);
    while (finished.length > MAX_FINISHED_JOBS) {
      const oldest = finished.shift();
      if (oldest !== undefined) this.#remove(oldest);
    }
  }
}
