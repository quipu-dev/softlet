/**
 * The tools the model gets. Relative paths resolve against the cell folder;
 * absolute paths reach anywhere, because a cell repairs other cells and `shell`
 * could always leave anyway.
 */
import { isUtf8 } from "node:buffer";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { ToolRegistry, type JsonObject, type ToolContext } from "@softlet/kernel";
import { mediaTypeOfBuffer, type AttachmentStore } from "./attachments.js";
import {
  JOB_TAIL_BYTES,
  MAX_FINISHED_JOBS,
  MAX_JOB_LABEL,
  MAX_RUNNING_JOBS,
  type JobService
} from "./jobs.js";
import type { ApplyResult } from "./state.js";

export const CELL_TOOL_NAMES = ["read", "write", "edit", "shell", "job", "apply"] as const;

export type CellToolName = (typeof CELL_TOOL_NAMES)[number];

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
const JOB_WAIT_DEFAULT_SECONDS = 120;
const JOB_WAIT_MAX_SECONDS = 600;

/**
 * What the prompt says about each tool. Kept next to the implementation so a new
 * tool cannot appear in the prompt without existing, or exist without a snippet.
 */
export const TOOL_PROMPTS: Record<CellToolName, { snippet: string; guidelines: string[] }> = {
  read: {
    snippet: "读取文件内容（UTF-8 文本或 PNG/JPEG/GIF/WebP 图片）；大文件用 offset/limit 按行分段；目录用 shell。",
    guidelines: [
      "看过的内容已经在上下文里；同一文件没变不必再 read，但它被 shell、构建或别的会话改过之后要重读。",
      "读取图片会消耗约 1000 token 并留在历史里；同一张图不必反复读。",
      "需要列目录时用 shell（例如 ls），read 只读文件；其他二进制文件用 shell，不要 read。"
    ]
  },
  write: {
    snippet: `整文件覆盖写入（UTF-8 文本，最多 ${MAX_WRITE} 字节）；父目录会自动创建；新建文件、大改用它。`,
    guidelines: ["新建文件或整体重写用 write；改局部用 edit；删除、移动、改权限用 shell。"]
  },
  edit: {
    snippet: "局部替换 UTF-8 文本；oldString 必须逐字匹配且恰好出现一次；小改优先用它。",
    guidelines: [`oldString 要带足够上下文以唯一定位；改动后的文件最长 ${MAX_WRITE} 字节，且不会新建文件。`]
  },
  shell: {
    snippet: `在 cell 根目录用 /bin/bash 跑一条命令；默认前台等 ${SHELL_FOREGROUND_SECONDS} 秒，没结束就转后台并返回 jobId；timeout 秒是硬上限（到点结束、不转后台）。无 TTY、无 stdin、每次新进程；超过 ${MAX_SHELL_LINES} 行或 ${MAX_SHELL_BYTES / 1024}KB 只留尾部，完整输出落文件。`,
    guidelines: [
      "命令在 cell 根目录执行，每次都是新的 /bin/bash：无 TTY、stdin 为 /dev/null；cd 与环境变量不跨调用保留，交互式命令用非交互参数。",
      "边界是 OS 权限，不是工具；没有路径沙箱，可以 cd ..、联网、删文件。",
      "需要盯住结果就在转后台后拿到的 jobId 上用 job wait <id>，不要 sleep 轮询，也不要反复 job read。",
      "传了 timeout 就是硬上限；想让服务/长任务继续跑，别传 timeout。",
      `输出只保留最后 ${MAX_SHELL_LINES} 行 / ${MAX_SHELL_BYTES / 1024}KB；完整输出路径见结果的 fullOutputPath（转后台后见 log）。`
    ]
  },
  job: {
    snippet: "后台任务：start 启动，list/read/wait/stop 只认本会话启动的任务；任务跨回合存在，热替换不结束，宿主进程退出时结束。",
    guidelines: [
      "要跑服务、监听、需要之后再看的命令用 job start；一次性且很快结束的命令用 shell。",
      "start 时给一个短标签（如「开发服务器」），任务页和 job list 用它识别；不填就用命令首行。",
      `需要结果用 job wait <id>（默认 ${JOB_WAIT_DEFAULT_SECONDS} 秒、最多 ${JOB_WAIT_MAX_SECONDS} 秒；超时返回仍在运行），不要 sleep 轮询。`,
      `job read 只回最后 ${JOB_TAIL_BYTES / 1024}KB（看 truncated）；完整日志在结果或 start 返回的 log 路径。停止回合不会停止后台任务。`,
      `同时最多 ${MAX_RUNNING_JOBS} 个运行中的任务（宿主级，跨会话共享）；已完成任务不占并发位，可见的已完成任务最多保留 ${MAX_FINISHED_JOBS} 个，旧的会被淘汰。`
    ]
  },
  apply: {
    snippet: "重建产物并热替换正在运行的服务（必须调用它，改动的源码才会在活的 cell 生效；apply 只构建、不跑测试）；返回构建日志、新的工具清单与工具增减；产物没变时返回 unchanged 且不换代码。改完 packages/ 后调用；构建失败时旧产物继续服务。页面刷新是显式操作。",
    guidelines: [
      "改完 packages/ 后调用 apply；shell 里的 pnpm build / pnpm test / pnpm probe 只是离线验证，不会更新正在运行的服务，也不会把新工具加进你的工具清单。",
      "新增或修改工具/路由后先 apply：只有调用它的这个回合会在工具边界交给新代码继续，下一步就能直接调用新工具，再去做测试验证；其它正在运行的回合留在旧生成里跑完，不会被中断。",
      "apply 的产物与当前生成逐字节相同时（unchanged:true、reloaded:false）不换代码也不打断回合，可以直接继续；它仍然会跑一次增量构建/输入摘要检查。",
      "apply 构建成功后立即热替换服务端（路由、工具、内核、planner 都是新代码），不需要重启；结果里的 addedTools/removedTools/tools 就是新请求里的工具事实。",
      "apply 失败时会把构建错误原样返回，旧产物继续服务；修好再 apply。",
      "页面上的界面产物也在 apply 时更新，但页面不会自动刷新；浮层会提示刷新，由读者决定。",
      "apply 串行执行：另一个构建在进行时，它会等前一个结束。",
      "不要和别的工具调用放在同一批：最好单独调用 apply；同批时把它放在最后，后面不要再有调用。同批排在 apply 之后的调用会在旧生成里继续跑，可能拖到热替换交接超时。",
      "改了启动层 packages/cell-host/src/main.ts 时 apply 会返回 bootChanged:true：产物已构建但运行中的进程仍跑旧启动层。让进程换代用用户端点 POST /api/restart（会打断所有会话且不自动续跑，不要自行调用）；它也会回收累积的旧模块图。",
      "改了启动器 start.js 时，改动由下一次 apply 的构建子进程加载，不需要重启；共享状态协议变化、外部依赖（尤其原生插件）升级、agent.json 的 runtime.entry 改动需要新进程。",
      "新增工具要同时登记到 CELL_TOOL_NAMES、TOOL_PROMPTS 与 createCellTools 的注册表；热换前的 verify 会检查每个工具名都有提示词条目。"
    ]
  }
};

export type { ApplyResult };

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
  onApply?: (handoff?: { session: string; turnId: string }) => Promise<ApplyResult>;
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
    description: `读取文件内容。相对路径从 cell 根算起，绝对路径与 ../ 可到任何地方（没有路径沙箱）。按 UTF-8 读文本；PNG/JPEG/GIF/WebP 图片会规范化后作为图片进入上下文；其他二进制文件不要 read，用 shell。单次最多 ${MAX_READ_LINES} 行或 ${MAX_READ_BYTES / 1024}KB，更大文件用 offset/limit；超过 ${MAX_READ_INPUT / (1024 * 1024)}MB 的文件拒绝。目录请用 shell（例如 ls）。`,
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
      return readText(textOf(buffer, rel), numberOf(args.offset), numberOf(args.limit));
    }
  });

  registry.register({
    name: "write",
    description: `写入文本文件（UTF-8）；父目录不存在会自动创建。整文件覆盖，最多 ${MAX_WRITE} 字节；改局部请优先用 edit；删除、移动、改权限用 shell。绝对路径与 ../ 可写到 cell 外（没有路径沙箱）；二进制文件用 shell。`,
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
      if (Buffer.byteLength(content) > MAX_WRITE) {
        throw new Error(`content_too_large: ${Buffer.byteLength(content)} bytes (max ${MAX_WRITE})`);
      }
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
      return { path: rel, bytes: Buffer.byteLength(content) } as unknown as JsonObject;
    }
  });

  registry.register({
    name: "edit",
    description: `在文本文件里把 oldString 逐字替换成 newString（UTF-8）。oldString 必须非空、恰好出现一次（含空白与换行）；不会新建文件；结果文件最多 ${MAX_WRITE} 字节；二进制不要用 edit。绝对路径与 ../ 可指向 cell 外（没有路径沙箱）。`,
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
      const text = textOf(readFileSync(target), rel);
      const first = text.indexOf(oldString);
      if (first < 0) throw new Error("oldString_not_found");
      if (text.indexOf(oldString, first + oldString.length) >= 0) throw new Error("oldString_not_unique");
      const next = text.slice(0, first) + newString + text.slice(first + oldString.length);
      if (Buffer.byteLength(next) > MAX_WRITE) {
        throw new Error(`content_too_large: ${Buffer.byteLength(next)} bytes (max ${MAX_WRITE})`);
      }
      writeFileSync(target, next);
      return { path: rel, replaced: 1 } as unknown as JsonObject;
    }
  });

  registry.register({
    name: "shell",
    description: `在 cell 根目录用 /bin/bash -c 运行一条命令，返回 stdout/stderr/exitCode。默认在前台等 ${SHELL_FOREGROUND_SECONDS} 秒；没结束就转入后台并返回 jobId 与 log（用 job read/wait/stop）。传 timeout（秒）是硬上限，到点结束、不转后台。每次都是新进程：无 TTY、stdin 为 /dev/null；cd 与环境变量不跨调用保留。超过 ${MAX_SHELL_LINES} 行或 ${MAX_SHELL_BYTES / 1024}KB 只保留尾部，完整输出落文件；运行中输出会陆续显示。它不是沙箱。`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["command"],
      properties: {
        command: { type: "string" },
        timeout: {
          type: "number",
          description: `硬超时秒数（1–${MAX_SHELL_TIMEOUT_SECONDS}）；省略则 ${SHELL_FOREGROUND_SECONDS} 秒后转后台`
        }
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
    description: `后台任务：start 启动并返回 id（及 log）；list 只列本会话的任务；read 读尾部日志；wait 等结束（默认 ${JOB_WAIT_DEFAULT_SECONDS} 秒、最多 ${JOB_WAIT_MAX_SECONDS} 秒）；stop 结束整个进程组。read/wait/stop 只认本会话的 id，跨会话返回 unknown_job。任务跨回合存在、热替换不结束，宿主进程退出时结束；同时最多 ${MAX_RUNNING_JOBS} 个运行中的任务，已完成任务最多保留 ${MAX_FINISHED_JOBS} 个；完整日志在 .softlet/jobs/ 下。`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["start", "list", "read", "wait", "stop"] },
        command: { type: "string", description: "start 时必填" },
        label: {
          type: "string",
          description: `start 时可选：给任务一个短名字（最多 ${MAX_JOB_LABEL} 字符），任务页和 list 用它识别`
        },
        id: { type: "string", description: "read / wait / stop 时必填" },
        timeoutSeconds: {
          type: "number",
          description: `wait 的上限秒数（1–${JOB_WAIT_MAX_SECONDS}），默认 ${JOB_WAIT_DEFAULT_SECONDS}`
        }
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
    description: "重建产物并热替换正在运行的服务（只跑 pnpm build/test 不会更新活的服务；apply 只构建、不运行测试）；返回构建日志、新的工具清单与工具增减。改完 packages/ 后调用；构建失败时旧产物继续服务。页面刷新是显式操作。",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    sideEffectLevel: "write",
    requiredScopes: [],
    execute: async () => {
      if (options.onApply === undefined) throw new Error("apply_unavailable");
      const handoff = turnId === undefined ? undefined : { session: sessionId, turnId };
      return (await options.onApply(handoff)) as unknown as JsonObject;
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
      log: jobLogPath(job.id),
      startedAt: new Date(job.startedAt).toISOString()
    } as unknown as JsonObject;
  }

  function describeJob(job: ReturnType<JobService["summary"]>): JsonObject {
    return {
      id: job.id,
      log: jobLogPath(job.id),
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
    const seconds = rawTimeout === undefined ? JOB_WAIT_DEFAULT_SECONDS : numberOf(rawTimeout);
    if (seconds === undefined || seconds < 1 || seconds > JOB_WAIT_MAX_SECONDS) {
      throw new Error(`invalid_timeout: ${String(rawTimeout)} (1-${JOB_WAIT_MAX_SECONDS} seconds)`);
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
      log: jobLogPath(jobId),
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

/** The model-visible path of a job's log; the same path is written by JobService. */
function jobLogPath(id: string): string {
  return join(".softlet", "jobs", `${id}.log`);
}

/** Text the model may edit; binary files are for shell commands, never read/edit. */
function textOf(buffer: Buffer, rel: string): string {
  if (!isUtf8(buffer) || buffer.includes(0)) throw new Error(`not_text: ${rel} (use shell)`);
  return buffer.toString("utf8");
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
    throw new Error(`invalid_timeout: ${String(value)} (1-${MAX_SHELL_TIMEOUT_SECONDS} seconds)`);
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
