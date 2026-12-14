/**
 * The tools the model gets. Relative paths resolve against the cell folder;
 * absolute paths reach anywhere, because a cell repairs other cells and `shell`
 * could always leave anyway.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { ToolRegistry, type JsonObject, type ToolContext } from "@softlet/kernel";
import { mediaTypeOfBuffer, type AttachmentStore } from "./attachments.js";
import { JOB_TAIL_BYTES, MAX_JOB_LABEL, MAX_RUNNING_JOBS, type JobService } from "./jobs.js";

export const CELL_TOOL_NAMES = ["read", "write", "edit", "shell", "job", "apply", "restart"] as const;

export type CellToolName = (typeof CELL_TOOL_NAMES)[number];

/**
 * What the prompt says about each tool. Kept next to the implementation so a new
 * tool cannot appear in the prompt without existing, or exist without a snippet.
 */
export const TOOL_PROMPTS: Record<CellToolName, { snippet: string; guidelines: string[] }> = {
  read: {
    snippet: "读取文件内容；大文件用 offset/limit 按行分段。图片会作为图片进入上下文（自动缩放并存为附件）。目录用 shell。",
    guidelines: [
      "看过的内容已经在上下文里；只有确实需要、且上下文里没有的文件才再 read。",
      "读取图片会消耗约 1000 token 并留在历史里；同一张图不必反复读。",
      "需要列目录时用 shell（例如 ls），read 只读文件。"
    ]
  },
  write: {
    snippet: "整文件写入；新建文件、大改用它。",
    guidelines: ["新建文件或整体重写用 write；改局部用 edit。"]
  },
  edit: {
    snippet: "局部替换，oldString 必须恰好出现一次；小改优先用它。",
    guidelines: []
  },
  shell: {
    snippet: "在 cell 根目录里跑命令；默认在前台等 60 秒，超过就转入后台并返回 job id；可传 timeout 秒表示硬上限（到点结束，不转后台）。超过 2000 行或 50KB 保留尾部，完整输出落文件。",
    guidelines: [
      "命令在 cell 根目录执行；边界是 OS 权限，不是工具。",
      "需要盯住结果就在收据后用 job wait <id>，不要 sleep 轮询，也不要反复 job read。",
      "传了 timeout 就是硬上限；想让服务/长任务继续跑，别传 timeout。"
    ]
  },
  job: {
    snippet: "后台任务：start 启动，list 列出，read 读尾部，wait 等结束，stop 结束。任务跨回合存在，宿主退出/重启时结束。",
    guidelines: [
      "要跑服务、监听、需要之后再看的命令用 job start；一次性且很快结束的命令用 shell。",
      "start 时给一个短标签（如「开发服务器」），任务页和 job list 用它识别；不填就用命令首行。",
      "需要结果用 job wait <id>（有上限，超时返回仍在运行），不要 sleep 轮询。",
      "job read 只回尾部；完整输出在它自己的日志文件里。停止回合不会停止后台任务。"
    ]
  },
  apply: {
    snippet: "重建产物；返回构建日志。改完 packages/ 后调用；构建失败时旧产物继续服务。",
    guidelines: [
      "改完一批源码再调用 apply，它会把构建错误原样返回；失败时旧产物继续服务。",
      "apply 只重建产物；改了宿主入口或路由要再重启，用 restart。",
      "apply 串行执行：另一个构建在进行时，它会等前一个结束。"
    ]
  },
  restart: {
    snippet: "重启这个 cell：本代进程退出，启动器重建并起下一代，当前回合默认在新进程里继续。改了宿主入口、路由或启动期逻辑后用它。",
    guidelines: [
      "只重建产物用 apply；需要加载新的服务端代码才用 restart。",
      "restart 默认让当前回合续跑；请求已经发出后不要再重启一次确认。",
      "新代码启动不起来时没有下一代可续跑；不确定就先 apply，构建错误会回到上下文。"
    ]
  }
};

export type ApplyResult = { ok: boolean; revision: number; log: string };

const MAX_READ_LINES = 2000;
const MAX_READ_BYTES = 50 * 1024;
const MAX_WRITE = 200_000;
/** The read tool refuses to buffer an arbitrarily large file into memory. */
const MAX_READ_INPUT = 64 * 1024 * 1024;
const MAX_SHELL_LINES = 2000;
const MAX_SHELL_BYTES = 50 * 1024;
/** How long a shell command may hold the turn before it becomes a background job. */
export const SHELL_FOREGROUND_SECONDS = 60;
/** How often a running command's output is pushed to the page. */
const PROGRESS_INTERVAL_MS = 400;
const MAX_SHELL_TIMEOUT_SECONDS = 86_400;

/** The limits the tools enforce. `/api/contract` publishes these as facts. */
export const CELL_LIMITS = {
  readLines: MAX_READ_LINES,
  readBytes: MAX_READ_BYTES,
  writeBytes: MAX_WRITE,
  shellLines: MAX_SHELL_LINES,
  shellBytes: MAX_SHELL_BYTES,
  shellTimeoutSeconds: MAX_SHELL_TIMEOUT_SECONDS,
  shellForegroundSeconds: SHELL_FOREGROUND_SECONDS,
  jobs: MAX_RUNNING_JOBS
} as const;

export type CellToolsOptions = {
  cellRoot: string;
  /** Host-level background processes; shared by every run in the cell. */
  jobs: JobService;
  /** The session and turn a job belongs to. */
  sessionId: string;
  turnId?: string;
  /** Test seam: shorten the foreground budget. */
  shellForegroundMs?: number;
  /** Rebuild the artifacts and bump the revision the page watches. */
  onApply?: () => Promise<ApplyResult>;
  /** Ask the host to restart; the host owns the marker and the exit. */
  onRestart?: (input: { resume: boolean; sessionId: string; turnId?: string }) => Promise<JsonObject>;
  /** Durable image storage; read admits pictures here before they reach history. */
  attachments?: AttachmentStore;
};

export function createCellTools(options: CellToolsOptions): ToolRegistry {
  const root = resolve(options.cellRoot);
  const attachments = options.attachments;
  const jobs = options.jobs;
  const sessionId = options.sessionId;
  const turnId = options.turnId;
  const foregroundMs = options.shellForegroundMs ?? SHELL_FOREGROUND_SECONDS * 1000;

  /**
   * Relative paths resolve against the cell; absolute paths are used as given.
   * There is no boundary here — the OS owns the real one.
   */
  function targetOf(path: unknown): { rel: string; target: string } {
    const value = typeof path === "string" ? path.trim() : "";
    if (value === "") throw new Error("path_required");
    return { rel: value, target: resolve(root, value) };
  }

  const registry = new ToolRegistry();

  registry.register({
    name: "read",
    description: "读取文件内容。相对路径从 cell 根算起（packages/、.），绝对路径指向任何地方。大文件用 offset/limit 按行读取；目录请用 shell（例如 ls）；图片会被规范化并存为附件，随后作为图片送进上下文。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string" },
        offset: { type: "number", description: "从第几行开始（1-indexed）" },
        limit: { type: "number", description: "最多读取多少行" }
      }
    },
    sideEffectLevel: "read",
    requiredScopes: [],
    execute: async (args) => {
      const { rel, target } = targetOf(args.path);
      if (!existsSync(target)) throw new Error(`not_found: ${rel}`);
      const stat = statSync(target);
      if (stat.isDirectory()) throw new Error(`not_a_file: ${rel} (use shell: ls ${rel})`);
      if (!stat.isFile()) throw new Error(`not_a_regular_file: ${rel}`);
      if (stat.size > MAX_READ_INPUT) throw new Error(`file_too_large: ${rel} (${stat.size} bytes; use shell)`);
      const buffer = readFileSync(target);
      if (mediaTypeOfBuffer(buffer) !== undefined) {
        // Admit once: the stored object is immutable, so every later request
        // sends the same bytes and the conversation's prefix stays cacheable.
        if (attachments === undefined) throw new Error("image_store_unavailable");
        const attachment = await attachments.admit({ data: buffer, name: basename(target) });
        return { kind: "image", attachment, path: rel } as unknown as JsonObject;
      }
      return readText(buffer.toString("utf8"), numberOf(args.offset), numberOf(args.limit));
    }
  });

  registry.register({
    name: "write",
    description: "写入文件；父目录不存在会自动创建。整文件覆盖，改局部请优先用 edit。绝对路径可以写到别的 cell。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path", "content"],
      properties: { path: { type: "string" }, content: { type: "string" } }
    },
    sideEffectLevel: "write",
    requiredScopes: [],
    execute: async (args) => {
      const { rel, target } = targetOf(args.path);
      const content = typeof args.content === "string" ? args.content : "";
      if (Buffer.byteLength(content) > MAX_WRITE) throw new Error("content_too_large");
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
      return { path: rel, bytes: Buffer.byteLength(content) } as unknown as JsonObject;
    }
  });

  registry.register({
    name: "edit",
    description: "在文件里把 oldString 替换成 newString。oldString 必须恰好出现一次。绝对路径可以指向别的 cell。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path", "oldString", "newString"],
      properties: {
        path: { type: "string" },
        oldString: { type: "string" },
        newString: { type: "string" }
      }
    },
    sideEffectLevel: "write",
    requiredScopes: [],
    execute: async (args) => {
      const { rel, target } = targetOf(args.path);
      if (!existsSync(target)) throw new Error(`not_found: ${rel}`);
      const oldString = typeof args.oldString === "string" ? args.oldString : "";
      const newString = typeof args.newString === "string" ? args.newString : "";
      if (oldString === "") throw new Error("oldString_required");
      const text = readFileSync(target, "utf8");
      const first = text.indexOf(oldString);
      if (first < 0) throw new Error("oldString_not_found");
      if (text.indexOf(oldString, first + oldString.length) >= 0) throw new Error("oldString_not_unique");
      const next = text.slice(0, first) + newString + text.slice(first + oldString.length);
      if (Buffer.byteLength(next) > MAX_WRITE) throw new Error("content_too_large");
      writeFileSync(target, next);
      return { path: rel, replaced: 1 } as unknown as JsonObject;
    }
  });

  registry.register({
    name: "shell",
    description: `在 cell 根目录里运行一条 shell 命令，返回 stdout/stderr/exitCode。默认在前台等 ${SHELL_FOREGROUND_SECONDS} 秒：命令还没结束就转入后台并返回 job id（用 job wait/read/stop）；传 timeout（秒）表示硬上限，到点结束、不转后台。超过 2000 行或 50KB 保留尾部，完整输出落文件；运行中输出会陆续显示。它不是沙箱。`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["command"],
      properties: {
        command: { type: "string" },
        timeout: { type: "number", description: "硬超时秒数；省略则 60 秒后转后台" }
      }
    },
    sideEffectLevel: "destructive",
    requiredScopes: [],
    execute: async (args, context) => {
      const command = typeof args.command === "string" ? args.command.trim() : "";
      if (command === "") throw new Error("command_required");
      return runShell(command, timeoutMsOf(args.timeout), context);
    }
  });

  registry.register({
    name: "job",
    description: "后台任务：start 启动并返回 id，list 列出，read 读尾部日志，wait 等结束（有上限），stop 结束整个进程组。任务跨回合存在，宿主退出/重启时一起结束；完整日志在 .softlet/jobs/ 下。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["start", "list", "read", "wait", "stop"] },
        command: { type: "string", description: "start 时必填" },
        label: { type: "string", description: "start 时可选：给任务一个短名字，任务页和 list 用它识别" },
        id: { type: "string", description: "read / wait / stop 时必填" },
        timeoutSeconds: { type: "number", description: "wait 的上限秒数，默认 120，最大 600" }
      }
    },
    sideEffectLevel: "destructive",
    requiredScopes: [],
    execute: async (args, context) => {
      const action = typeof args.action === "string" ? args.action : "";
      const id = typeof args.id === "string" ? args.id.trim() : "";
      if (action === "start") {
        return startJob(
          typeof args.command === "string" ? args.command.trim() : "",
          typeof args.label === "string" ? args.label.trim().slice(0, MAX_JOB_LABEL) : ""
        );
      }
      if (action === "list") return { jobs: jobs.list({ sessionId }).map(describeJob) } as unknown as JsonObject;
      if (action === "read") {
        requireJob(id);
        const tail = jobs.readTail(id);
        return { ...describeJob(jobs.summary(id, sessionId)), ...tail } as unknown as JsonObject;
      }
      if (action === "wait") return waitJob(id, args.timeoutSeconds, context);
      if (action === "stop") {
        requireJob(id);
        const stopped = jobs.stop(id, sessionId);
        if (!stopped.stopped) return stopped as unknown as JsonObject;
        // Give the signal a moment so the result says what actually happened.
        const waited = await jobs.wait(id, 1500, sessionId);
        return { id, stopped: true, status: waited.job.status } as unknown as JsonObject;
      }
      throw new Error(`unknown_action: ${action}`);
    }
  });

  registry.register({
    name: "apply",
    description: "重建产物并让页面刷新；返回构建日志。改完 packages/ 后调用；构建失败时页面保持旧版本。",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    sideEffectLevel: "write",
    requiredScopes: [],
    execute: async () => {
      if (options.onApply === undefined) throw new Error("apply_unavailable");
      return (await options.onApply()) as unknown as JsonObject;
    }
  });

  registry.register({
    name: "restart",
    description: "重启这个 cell：本代进程以 75 退出，启动器重建并起下一代；默认让当前回合在新进程里继续。改了宿主入口、路由或启动期逻辑后调用。只重建产物用 apply。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        resume: { type: "boolean", description: "是否让当前回合在新进程里强制续跑，默认 true；新代码启动失败时没有下一代可续跑。" }
      }
    },
    sideEffectLevel: "destructive",
    requiredScopes: [],
    execute: async (args) => {
      if (options.onRestart === undefined) throw new Error("restart_unavailable");
      return options.onRestart({
        resume: args.resume !== false,
        sessionId,
        ...(turnId === undefined ? {} : { turnId })
      });
    }
  });

  function startJob(command: string, label: string): JsonObject {
    const job = jobs.start(command, {
      sessionId,
      origin: "job",
      visible: true,
      ...(turnId === undefined ? {} : { turnId }),
      ...(label === "" ? {} : { label })
    });
    return {
      id: job.id,
      pid: job.pid,
      ...(job.label === undefined ? {} : { label: job.label }),
      log: join(".softlet", "jobs", `${job.id}.log`),
      startedAt: new Date(job.startedAt).toISOString()
    } as unknown as JsonObject;
  }

  function describeJob(job: ReturnType<JobService["summary"]>): JsonObject {
    return {
      id: job.id,
      command: job.command,
      ...(job.label === undefined ? {} : { label: job.label }),
      origin: job.origin,
      sessionId: job.sessionId,
      status: job.status,
      pid: job.pid,
      startedAt: new Date(job.startedAt).toISOString(),
      ...(job.exitCode === undefined ? {} : { exitCode: job.exitCode }),
      ...(job.signal === undefined ? {} : { signal: job.signal }),
      ...(job.endedAt === undefined ? {} : { endedAt: new Date(job.endedAt).toISOString() })
    } as unknown as JsonObject;
  }

  /** A job this run cannot see (another session's, or gone) is not addressable. */
  function requireJob(id: string): string {
    if (id === "") throw new Error("id_required");
    jobs.summary(id, sessionId);
    return id;
  }

  async function waitJob(id: string, rawTimeout: unknown, context: ToolContext): Promise<JsonObject> {
    requireJob(id);
    const seconds = rawTimeout === undefined ? 120 : numberOf(rawTimeout);
    if (seconds === undefined || seconds < 1 || seconds > 600) {
      throw new Error(`invalid_timeout: ${String(rawTimeout)}`);
    }
    const waited = await jobs.wait(id, seconds * 1000, sessionId, context.abortSignal);
    return {
      ...describeJob(waited.job),
      settled: waited.settled,
      aborted: waited.aborted,
      waitedMs: waited.waitedMs,
      tail: waited.tail,
      bytes: waited.bytes,
      ...(waited.settled
        ? {}
        : { note: "任务仍在后台运行；可以先做别的，稍后再 wait 或 read。" })
    } as unknown as JsonObject;
  }

  /**
   * One shell command. It is a job from the first byte, but invisible while it
   * fits in the foreground budget: that way promotion is a flag change, not a
   * transfer of stdout ownership. A command that settles first is discarded and
   * its output is returned exactly like before.
   */
  async function runShell(
    command: string,
    timeoutMs: number | undefined,
    context: ToolContext
  ): Promise<JsonObject> {
    const explicit = timeoutMs !== undefined;
    const budgetMs = timeoutMs ?? foregroundMs;
    const stdout = new Tail();
    const stderr = new Tail();
    let pending = "";
    const decoder = new StringDecoder("utf8");
    const flushProgress = (): void => {
      if (pending === "") return;
      const text = pending;
      pending = "";
      context.reportProgress?.({ text });
    };

    const job = jobs.start(command, {
      sessionId,
      origin: "shell",
      visible: false,
      ...(turnId === undefined ? {} : { turnId })
    });
    const jobId = job.id;
    const detach = jobs.attach(jobId, (chunk, channel) => {
      if (channel === "stdout") stdout.push(chunk);
      else stderr.push(chunk);
      pending += decoder.write(chunk);
    });
    const progressTimer = setInterval(flushProgress, PROGRESS_INTERVAL_MS);
    progressTimer.unref();

    let finished = false;
    const end = (): void => {
      if (finished) return;
      finished = true;
      clearInterval(progressTimer);
      pending += decoder.end();
      flushProgress();
      detach();
    };

    const collect = (exitCode: number, extra: Record<string, unknown> = {}): JsonObject => {
      end();
      const out = stdout.finish();
      const err = stderr.finish();
      const truncated = out.truncated || err.truncated;
      const logPath = jobs.logPath(jobId);
      jobs.discard(jobId, { keepLog: truncated });
      return {
        exitCode,
        stdout: out.text,
        stderr: err.text,
        truncated,
        // A default call reports the budget it gave before backgrounding; an
        // explicit timeout keeps the old hard-limit shape.
        ...(explicit
          ? { timeoutMs: budgetMs }
          : { foregroundSeconds: Math.round(budgetMs / 1000) }),
        ...(truncated ? { fullOutputPath: logPath } : {}),
        ...extra
      } as unknown as JsonObject;
    };

    const stopAndWait = async (): Promise<void> => {
      try {
        jobs.stop(jobId);
      } catch {
        return;
      }
      await Promise.race([
        jobs.exitOf(jobId),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1500);
          timer.unref();
        })
      ]);
    };

    const waited = await jobs.wait(jobId, budgetMs, sessionId, context.abortSignal);
    if (waited.settled) return collect(waited.job.exitCode ?? 0);
    if (waited.aborted) {
      await stopAndWait();
      return collect(130, { aborted: true });
    }
    // The process can settle between the deadline and this check; a completed
    // command must not be reported as "moved to background".
    if (jobs.isSettled(jobId)) return collect(jobs.summary(jobId).exitCode ?? 0);
    if (explicit) {
      await stopAndWait();
      return collect(124, { timedOut: true });
    }

    jobs.promote(jobId);
    end();
    const tail = jobs.readTail(jobId);
    return {
      background: true,
      jobId,
      pid: job.pid,
      startedAt: new Date(job.startedAt).toISOString(),
      movedAt: new Date().toISOString(),
      foregroundSeconds: Math.round(budgetMs / 1000),
      bytes: tail.bytes,
      tail: tail.tail,
      note: "命令仍在后台运行；用 job read 查看，job wait 等待，job stop 结束。停止回合不会结束它。"
    } as unknown as JsonObject;
  }

  return registry;
}

function numberOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : undefined;
}

/** Absent means "let the foreground budget turn it into a background job". */
function timeoutMsOf(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > MAX_SHELL_TIMEOUT_SECONDS
  ) {
    throw new Error(`invalid_timeout: ${String(value)}`);
  }
  return Math.round(value * 1000);
}

/** The requested line range, cut at the same line/byte limits as the shell tail. */
function readText(text: string, offset: number | undefined, limit: number | undefined): string {
  if (text === "") return "";
  const lines = text.split("\n");
  const total = text.endsWith("\n") ? lines.length - 1 : lines.length;
  const start = offset === undefined ? 0 : Math.max(0, offset - 1);
  if (start >= total) throw new Error(`offset_out_of_range: ${String(offset)} (${total} lines)`);
  const end = limit === undefined ? total : Math.min(total, start + Math.max(0, limit));
  const selected = lines.slice(start, end);

  if (selected.length > 0 && byteLength(selected[0] ?? "") > MAX_READ_BYTES) {
    const line = start + 1;
    return `${headText(selected[0] ?? "", MAX_READ_BYTES)}\n\n…（第 ${line} 行超过 50KB，只显示前 50KB；用 shell 查看剩余）`;
  }

  let count = 0;
  let bytes = 0;
  for (const [index, line] of selected.entries()) {
    const size = byteLength(line) + (index === 0 ? 0 : 1);
    if (count >= MAX_READ_LINES || bytes + size > MAX_READ_BYTES) break;
    count += 1;
    bytes += size;
  }

  if (count === selected.length) {
    if (start === 0 && end === total) return text;
    const out = selected.join("\n");
    return end < total ? `${out}\n\n…（还有 ${total - end} 行，用 offset=${end + 1} 继续）` : out;
  }

  const out = selected.slice(0, count).join("\n");
  return `${out}\n\n…（显示第 ${start + 1}-${start + count} 行，共 ${total} 行；用 offset=${start + count + 1} 继续）`;
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** The longest prefix at or below `maxBytes`, never cutting a surrogate pair. */
function headText(text: string, maxBytes: number): string {
  let out = "";
  let bytes = 0;
  for (const char of text) {
    const size = byteLength(char);
    if (bytes + size > maxBytes) break;
    out += char;
    bytes += size;
  }
  return out;
}

/** The last lines of a stream, with the exact full stream spilled elsewhere. */
class Tail {
  readonly #decoder = new StringDecoder("utf8");
  #text = "";
  #droppedFront = false;

  push(chunk: Buffer): void {
    this.#text += this.#decoder.write(chunk);
    if (this.#text.length > 200_000) {
      this.#text = this.#text.slice(-200_000);
      this.#droppedFront = true;
    }
  }

  finish(): { text: string; truncated: boolean } {
    this.#text += this.#decoder.end();
    const lines = this.#text.split("\n");
    const lineCount = this.#text === "" ? 0 : this.#text.endsWith("\n") ? lines.length - 1 : lines.length;
    if (!this.#droppedFront && byteLength(this.#text) <= MAX_SHELL_BYTES && lineCount <= MAX_SHELL_LINES) {
      return { text: this.#text, truncated: false };
    }

    let partial = "";
    if (this.#droppedFront) partial = lines.shift() ?? "";
    const kept: string[] = [];
    let bytes = 0;
    let truncated = this.#droppedFront;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index] ?? "";
      const size = byteLength(line) + (kept.length === 0 ? 0 : 1);
      if (kept.length >= MAX_SHELL_LINES || bytes + size > MAX_SHELL_BYTES) {
        truncated = true;
        break;
      }
      kept.push(line);
      bytes += size;
    }
    kept.reverse();
    if (kept.length === 0) {
      const last = lines.at(-1) ?? partial;
      return { text: tailText(last, MAX_SHELL_BYTES), truncated: true };
    }
    return { text: kept.join("\n"), truncated };
  }
}

/** The longest suffix at or below `maxBytes`, never cutting a surrogate pair. */
function tailText(text: string, maxBytes: number): string {
  let out = "";
  let bytes = 0;
  for (let index = text.length - 1; index >= 0; ) {
    const code = text.charCodeAt(index);
    const width = index > 0 && code >= 0xdc00 && code <= 0xdfff && text.charCodeAt(index - 1) >= 0xd800 && text.charCodeAt(index - 1) <= 0xdbff ? 2 : 1;
    const char = text.slice(index - width + 1, index + 1);
    const size = byteLength(char);
    if (bytes + size > maxBytes) break;
    out = char + out;
    bytes += size;
    index -= width;
  }
  return out;
}
