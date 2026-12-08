/**
 * The tools the model gets. Relative paths resolve against the cell folder;
 * absolute paths reach anywhere, because a cell repairs other cells and `shell`
 * could always leave anyway.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { ToolRegistry, type JsonObject, type ToolContext } from "@softlet/kernel";

export const CELL_TOOL_NAMES = ["read", "write", "edit", "shell", "job", "apply"] as const;

export type CellToolName = (typeof CELL_TOOL_NAMES)[number];

/**
 * What the prompt says about each tool. Kept next to the implementation so a new
 * tool cannot appear in the prompt without existing, or exist without a snippet.
 */
export const TOOL_PROMPTS: Record<CellToolName, { snippet: string; guidelines: string[] }> = {
  read: {
    snippet: "读取文件内容；大文件用 offset/limit 按行分段。目录用 shell。",
    guidelines: [
      "看过的内容已经在上下文里；只有确实需要、且上下文里没有的文件才再 read。",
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
    snippet: "在 cell 根目录里跑命令；超过 2000 行或 50KB 保留尾部，完整输出落临时文件；可传 timeout 秒。",
    guidelines: ["命令在 cell 根目录执行；边界是 OS 权限，不是工具。"]
  },
  job: {
    snippet: "把长命令放到后台跑：start 拿 id，read 看输出，stop 结束。宿主退出时一起消失。",
    guidelines: [
      "要跑服务、监听、需要之后再看的命令用 job start；一次性且很快结束的命令用 shell。",
      "job read 只回尾部；完整输出在它自己的日志文件里。"
    ]
  },
  apply: {
    snippet: "重建产物并让页面刷新；返回构建日志。",
    guidelines: [
      "改完一批源码再调用 apply，它会把构建错误原样返回；失败时页面保持旧版本。",
      "apply 只重建产物；改了服务端路由或入口要再重启（POST /api/restart，启动器会自己把它带回来）。",
      "回合进行中，人点页面上的 apply 会被拒绝（409）；你就在这一轮里，用 apply 工具，不要走 HTTP。"
    ]
  }
};

export type ApplyResult = { ok: boolean; revision: number; log: string };

/** Background processes keep their own log under the cell and die with the host. */
type Job = {
  id: string;
  command: string;
  child: ChildProcess;
  logPath: string;
  startedAt: number;
  status: "running" | "exited" | "stopped";
  exitCode?: number | null;
  endedAt?: number;
};

const MAX_READ_LINES = 2000;
const MAX_READ_BYTES = 50 * 1024;
const MAX_WRITE = 200_000;
const MAX_SHELL_LINES = 2000;
const MAX_SHELL_BYTES = 50 * 1024;
const DEFAULT_SHELL_TIMEOUT_SECONDS = 30;
const MAX_JOBS = 8;
const JOB_TAIL_BYTES = 8 * 1024;
/** How often a running command's output is pushed to the page. */
const PROGRESS_INTERVAL_MS = 400;
const MAX_SHELL_TIMEOUT_SECONDS = 86_400;

export type CellToolsOptions = {
  cellRoot: string;
  /** Rebuild the artifacts and bump the revision the page watches. */
  onApply?: () => Promise<ApplyResult>;
};

export function createCellTools(options: CellToolsOptions): ToolRegistry {
  const root = resolve(options.cellRoot);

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
    description: "读取文件内容。相对路径从 cell 根算起（packages/、.），绝对路径指向任何地方。大文件用 offset/limit 按行读取；目录请用 shell（例如 ls）；图片返回类型与尺寸，内容不送进模型。",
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
      const image = imageInfo(target);
      if (image !== undefined) {
        // The provider this cell talks to takes text only, so the picture is
        // described, not attached: the reader sees it in the page, the model
        // gets type, size and a way to reason about it.
        return { ...image, path: rel } as unknown as JsonObject;
      }
      return readText(readFileSync(target, "utf8"), numberOf(args.offset), numberOf(args.limit));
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
      if (content.length > MAX_WRITE) throw new Error("content_too_large");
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
      if (next.length > MAX_WRITE) throw new Error("content_too_large");
      writeFileSync(target, next);
      return { path: rel, replaced: 1 } as unknown as JsonObject;
    }
  });

  registry.register({
    name: "shell",
    description: "在 cell 根目录里运行一条 shell 命令，返回 stdout/stderr/exitCode。超过 2000 行或 50KB 保留尾部，完整输出保存到临时文件；可选 timeout（秒，默认 30）；运行中输出会陆续显示；超时或回合被停止时连同子进程一起结束。它不是沙箱。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["command"],
      properties: {
        command: { type: "string" },
        timeout: { type: "number", description: "超时秒数；省略时 30 秒" }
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
    description: "后台任务：start 启动并返回 id，list 列出，read 读尾部日志，stop 结束整个进程组。宿主退出时任务一起消失；完整日志在 .softlet/jobs/ 下。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["start", "list", "read", "stop"] },
        command: { type: "string", description: "start 时必填" },
        id: { type: "string", description: "read / stop 时必填" }
      }
    },
    sideEffectLevel: "destructive",
    requiredScopes: [],
    execute: async (args) => {
      const action = typeof args.action === "string" ? args.action : "";
      if (action === "start") return startJob(typeof args.command === "string" ? args.command.trim() : "");
      if (action === "list") return { jobs: [...jobs.values()].map(describeJob) } as unknown as JsonObject;
      if (action === "read") return readJob(typeof args.id === "string" ? args.id.trim() : "");
      if (action === "stop") return stopJob(typeof args.id === "string" ? args.id.trim() : "");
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

  const jobs = new Map<string, Job>();
  const jobsDir = join(root, ".softlet", "jobs");
  let jobSequence = 0;

  function startJob(command: string): JsonObject {
    if (command === "") throw new Error("command_required");
    if (jobs.size >= MAX_JOBS) throw new Error(`too_many_jobs: ${jobs.size}`);
    mkdirSync(jobsDir, { recursive: true });
    jobSequence += 1;
    const id = `job-${Date.now().toString(36)}-${jobSequence}`;
    const logPath = join(jobsDir, `${id}.log`);
    // Create it now: `read` may arrive before the command writes anything.
    writeFileSync(logPath, "");
    const sink = createWriteStream(logPath, { flags: "a" });
    const child = spawn(command, {
      cwd: root,
      shell: "/bin/bash",
      // Its own group, so the whole pipeline can be stopped at once.
      detached: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const job: Job = { id, command, child, logPath, startedAt: Date.now(), status: "running" };
    jobs.set(id, job);
    child.stdout?.on("data", (chunk: Buffer) => void sink.write(chunk));
    child.stderr?.on("data", (chunk: Buffer) => void sink.write(chunk));
    child.on("exit", (code, signal) => {
      job.status = job.status === "stopped" ? "stopped" : "exited";
      job.exitCode = code ?? (signal === null ? 0 : 128);
      job.endedAt = Date.now();
      sink.end();
    });
    child.on("error", () => {
      job.status = "exited";
      job.exitCode = 1;
      job.endedAt = Date.now();
      sink.end();
    });
    return {
      id,
      pid: child.pid ?? null,
      log: join(".softlet", "jobs", `${id}.log`),
      startedAt: new Date(job.startedAt).toISOString()
    } as unknown as JsonObject;
  }

  function describeJob(job: Job): JsonObject {
    return {
      id: job.id,
      command: job.command,
      status: job.status,
      pid: job.child.pid ?? null,
      startedAt: new Date(job.startedAt).toISOString(),
      ...(job.exitCode === undefined ? {} : { exitCode: job.exitCode }),
      ...(job.endedAt === undefined ? {} : { endedAt: new Date(job.endedAt).toISOString() })
    } as unknown as JsonObject;
  }

  function readJob(id: string): JsonObject {
    const job = jobs.get(id);
    if (job === undefined) throw new Error(`unknown_job: ${id}`);
    const size = statSync(job.logPath).size;
    const start = Math.max(0, size - JOB_TAIL_BYTES);
    const fd = openSync(job.logPath, "r");
    let tail = "";
    try {
      const buffer = Buffer.alloc(size - start);
      if (buffer.length > 0) {
        readSync(fd, buffer, 0, buffer.length, start);
        tail = new TextDecoder().decode(buffer);
      }
    } finally {
      closeSync(fd);
    }
    return {
      ...describeJob(job),
      tail,
      bytes: size,
      truncated: start > 0
    } as unknown as JsonObject;
  }

  function stopJob(id: string): JsonObject {
    const job = jobs.get(id);
    if (job === undefined) throw new Error(`unknown_job: ${id}`);
    const wasRunning = job.status === "running";
    if (wasRunning) {
      signalGroup(job.child, "SIGTERM");
      job.status = "stopped";
      job.endedAt = Date.now();
      setTimeout(() => {
        if (job.child.exitCode === null) signalGroup(job.child, "SIGKILL");
      }, 1000).unref();
    }
    return { id, stopped: wasRunning, status: job.status } as unknown as JsonObject;
  }

  /**
   * Run a command with a retained tail, the full output in a spill file when it
   * is cut, live progress while it runs, and a process group that dies with the
   * turn. The group matters: killing bash alone leaves its children running.
   */
  async function runShell(command: string, timeoutMs: number, context: ToolContext): Promise<JsonObject> {
    const spillDir = mkdtempSync(join(tmpdir(), "softlet-shell-"));
    const spillPath = join(spillDir, "output.log");
    const sink = createWriteStream(spillPath);
    const stdout = new Tail();
    const stderr = new Tail();
    const progressDecoder = new StringDecoder("utf8");
    let pending = "";
    const flushProgress = (): void => {
      if (pending === "") return;
      const text = pending;
      pending = "";
      context.reportProgress?.({ text });
    };
    const progressTimer = setInterval(flushProgress, PROGRESS_INTERVAL_MS);
    progressTimer.unref();

    const child = spawn(command, {
      cwd: root,
      shell: "/bin/bash",
      detached: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let timedOut = false;
    let aborted = false;
    let killTimer: NodeJS.Timeout | undefined;
    const stopGroup = (): void => {
      signalGroup(child, "SIGTERM");
      killTimer = setTimeout(() => signalGroup(child, "SIGKILL"), 1000);
      killTimer.unref();
    };
    const signal = context.abortSignal;
    const onAbort = (): void => {
      aborted = true;
      stopGroup();
    };
    if (signal?.aborted === true) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      stopGroup();
    }, timeoutMs);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout.push(chunk);
      sink.write(chunk);
      pending += progressDecoder.write(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr.push(chunk);
      sink.write(chunk);
      pending += progressDecoder.write(chunk);
    });

    try {
      const { code, signal: exitSignal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (done, fail) => {
          child.once("error", fail);
          child.once("close", (exitCode, closeSignal) => done({ code: exitCode, signal: closeSignal }));
        }
      );
      pending += progressDecoder.end();
      flushProgress();
      await new Promise<void>((done) => sink.end(done));
      const out = stdout.finish();
      const err = stderr.finish();
      const truncated = out.truncated || err.truncated;
      if (!truncated) rmSync(spillDir, { recursive: true, force: true });
      return {
        exitCode: aborted ? 130 : timedOut ? 124 : code ?? (exitSignal === null ? 1 : 128),
        stdout: out.text,
        stderr: err.text,
        truncated,
        timeoutMs,
        ...(timedOut ? { timedOut: true } : {}),
        ...(aborted ? { aborted: true } : {}),
        ...(truncated ? { fullOutputPath: spillPath } : {})
      } as unknown as JsonObject;
    } catch (error) {
      sink.destroy();
      rmSync(spillDir, { recursive: true, force: true });
      throw error;
    } finally {
      clearInterval(progressTimer);
      clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  return registry;
}

/** Signal the whole process group, falling back to the child alone. */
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

function numberOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : undefined;
}

function timeoutMsOf(value: unknown): number {
  if (value === undefined) return DEFAULT_SHELL_TIMEOUT_SECONDS * 1000;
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

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp"
};

/** Type, byte size and (when the header says) pixel size of an image file. */
function imageInfo(path: string): { kind: "image"; mime: string; bytes: number; width?: number; height?: number } | undefined {
  const mime = IMAGE_MIME[extname(path).toLowerCase()];
  if (mime === undefined) return undefined;
  const buffer = readFileSync(path);
  const size = pixelSize(buffer, mime);
  return {
    kind: "image",
    mime,
    bytes: buffer.byteLength,
    ...(size === undefined ? {} : size)
  };
}

/** Read the dimensions from the header; undefined when the format hides them. */
function pixelSize(buffer: Buffer, mime: string): { width: number; height: number } | undefined {
  try {
    if (mime === "image/png" && buffer.length >= 24 && buffer.toString("ascii", 12, 16) === "IHDR") {
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }
    if (mime === "image/gif" && buffer.length >= 10) {
      return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
    }
    if (mime === "image/jpeg") {
      let offset = 2;
      while (offset + 9 < buffer.length) {
        if (buffer[offset] !== 0xff) return undefined;
        const marker = buffer[offset + 1] ?? 0;
        const length = buffer.readUInt16BE(offset + 2);
        // SOF0…SOF3, SOF5…SOF7, SOF9…SOF11, SOF13…SOF15 carry the frame size.
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) };
        }
        offset += 2 + length;
      }
    }
  } catch {
    // A truncated or malformed header: the type and size are still useful.
  }
  return undefined;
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
