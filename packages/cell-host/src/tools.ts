/**
 * The four tools the model gets. Relative paths resolve against the cell folder;
 * absolute paths reach anywhere, because a cell repairs other cells and `shell`
 * could always leave anyway.
 */
import { exec } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { ToolRegistry, type JsonObject } from "@softlet/kernel";

export const CELL_TOOL_NAMES = ["read", "write", "edit", "shell", "apply"] as const;

export type CellToolName = (typeof CELL_TOOL_NAMES)[number];

/**
 * What the prompt says about each tool. Kept next to the implementation so a new
 * tool cannot appear in the prompt without existing, or exist without a snippet.
 */
export const TOOL_PROMPTS: Record<CellToolName, { snippet: string; guidelines: string[] }> = {
  read: {
    snippet: "读取文件或列目录；相对路径从 cell 根算起，绝对路径可指向任何位置。",
    guidelines: ["看过的内容已经在上下文里；只有确实需要、且上下文里没有的文件才再 read。"]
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
    snippet: "在 cell 根目录里跑命令，默认 30 秒超时，返回 stdout/stderr/exitCode。",
    guidelines: ["命令在 cell 根目录执行；边界是 OS 权限，不是工具。"]
  },
  apply: {
    snippet: "重建产物并让页面刷新；返回构建日志。",
    guidelines: [
      "改完一批源码再调用 apply，它会把构建错误原样返回；失败时页面保持旧版本。",
      "apply 只重建产物；改了服务端路由或入口要再让使用者重启（POST /api/restart）。"
    ]
  }
};

export type ApplyResult = { ok: boolean; revision: number; log: string };

const MAX_READ = 48_000;
const MAX_WRITE = 200_000;
const MAX_SHELL_OUTPUT = 20_000;

export type CellToolsOptions = {
  cellRoot: string;
  /** Called after a change that may affect what the browser shows. */
  onChange?: () => void;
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
    description: "读取文件或目录。相对路径从 cell 根算起（app/index.html、.），绝对路径指向任何地方（包括别的 cell）。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: { path: { type: "string" } }
    },
    sideEffectLevel: "read",
    requiredScopes: [],
    execute: async (args) => {
      const { rel, target } = targetOf(args.path);
      if (!existsSync(target)) throw new Error(`not_found: ${rel}`);
      const stat = statSync(target);
      if (stat.isDirectory()) {
        const entries = readdirSync(target, { withFileTypes: true })
          .map((entry) => `${entry.isDirectory() ? "dir " : "file"} ${entry.name}`)
          .sort();
        return { path: rel, entries } as unknown as JsonObject;
      }
      const text = readFileSync(target, "utf8");
      const content = text.length > MAX_READ ? `${text.slice(0, MAX_READ)}\n…（已截断，共 ${text.length} 字符）` : text;
      return { path: rel, content } as unknown as JsonObject;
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
      options.onChange?.();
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
      options.onChange?.();
      return { path: rel, replaced: 1 } as unknown as JsonObject;
    }
  });

  registry.register({
    name: "shell",
    description: "在 cell 根目录里运行一条 shell 命令，返回 stdout/stderr/exitCode。用于列文件、检查语法、跑构建；它不是沙箱。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["command"],
      properties: { command: { type: "string" } }
    },
    sideEffectLevel: "destructive",
    requiredScopes: [],
    execute: async (args) => {
      const command = typeof args.command === "string" ? args.command.trim() : "";
      if (command === "") throw new Error("command_required");
      const result = await new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
        exec(command, { cwd: root, timeout: 30_000, maxBuffer: 1_000_000, shell: "/bin/bash" }, (error, stdout, stderr) => {
          const code = error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1;
          done({ code, stdout: String(stdout), stderr: String(stderr) });
        });
      });
      options.onChange?.();
      return {
        exitCode: result.code,
        stdout: result.stdout.slice(0, MAX_SHELL_OUTPUT),
        stderr: result.stderr.slice(0, MAX_SHELL_OUTPUT)
      } as unknown as JsonObject;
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
      const result = await options.onApply();
      if (result.ok) options.onChange?.();
      return result as unknown as JsonObject;
    }
  });

  return registry;
}

/** A compact outline of app/ for the prompt; avoids a read call on every turn. */
export function appOutline(appRoot: string, depth = 3): string {
  const root = resolve(appRoot || ".");
  if (appRoot === "" || !existsSync(root)) return "（空）";
  const lines: string[] = [];
  function walk(dir: string, level: number): void {
    if (level > depth) return;
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const path = `${relative(root, dir) ? `${relative(root, dir)}/` : ""}${entry.name}`;
      if (entry.isDirectory()) {
        lines.push(`${path}/`);
        walk(resolve(dir, entry.name), level + 1);
      } else {
        lines.push(path);
      }
    }
  }
  if (existsSync(root)) walk(root, 1);
  return lines.length === 0 ? "（空）" : lines.join("\n");
}
