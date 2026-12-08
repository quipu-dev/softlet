/**
 * The tools the model gets. Relative paths resolve against the cell folder;
 * absolute paths reach anywhere, because a cell repairs other cells and `shell`
 * could always leave anyway.
 */
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { ToolRegistry, type JsonObject } from "@softlet/kernel";

export const CELL_TOOL_NAMES = ["read", "write", "edit", "shell", "apply"] as const;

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

const MAX_READ_LINES = 2000;
const MAX_READ_BYTES = 50 * 1024;
const MAX_WRITE = 200_000;
const MAX_SHELL_LINES = 2000;
const MAX_SHELL_BYTES = 50 * 1024;
const DEFAULT_SHELL_TIMEOUT_SECONDS = 30;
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
    description: "读取文件内容。相对路径从 cell 根算起（packages/、.），绝对路径指向任何地方。大文件用 offset/limit 按行读取；目录请用 shell（例如 ls）。",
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
    description: "在 cell 根目录里运行一条 shell 命令，返回 stdout/stderr/exitCode。输出超过 2000 行或 50KB 时保留尾部，完整输出保存到临时文件；可选 timeout（秒，默认 30）。它不是沙箱。",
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
    execute: async (args) => {
      const command = typeof args.command === "string" ? args.command.trim() : "";
      if (command === "") throw new Error("command_required");
      return runShell(command, timeoutMsOf(args.timeout));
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

  /** Run a command with a retained tail and the full output in a spill file when it is cut. */
  async function runShell(command: string, timeoutMs: number): Promise<JsonObject> {
    const spillDir = mkdtempSync(join(tmpdir(), "softlet-shell-"));
    const spillPath = join(spillDir, "output.log");
    const sink = createWriteStream(spillPath);
    const stdout = new Tail();
    const stderr = new Tail();
    const child = spawn(command, {
      cwd: root,
      shell: "/bin/bash",
      stdio: ["ignore", "pipe", "pipe"]
    });

    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 1000);
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout.push(chunk);
      sink.write(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr.push(chunk);
      sink.write(chunk);
    });

    try {
      const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (done, fail) => {
          child.once("error", fail);
          child.once("close", (exitCode, exitSignal) => done({ code: exitCode, signal: exitSignal }));
        }
      );
      await new Promise<void>((done) => sink.end(done));
      const out = stdout.finish();
      const err = stderr.finish();
      const truncated = out.truncated || err.truncated;
      if (!truncated) rmSync(spillDir, { recursive: true, force: true });
      return {
        exitCode: timedOut ? 124 : code ?? (signal === null ? 1 : 128),
        stdout: out.text,
        stderr: err.text,
        truncated,
        ...(timedOut ? { timedOut: true } : {}),
        ...(truncated ? { fullOutputPath: spillPath } : {})
      } as unknown as JsonObject;
    } catch (error) {
      sink.destroy();
      rmSync(spillDir, { recursive: true, force: true });
      throw error;
    } finally {
      clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
    }
  }

  return registry;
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
