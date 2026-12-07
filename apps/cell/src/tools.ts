/** The four tools the model gets. They only touch `app/`; packages and manifest are out of scope. */
import { exec } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { ToolRegistry, type JsonObject } from "@softlet/kernel";

export const CELL_TOOL_NAMES = ["read", "write", "edit", "shell"] as const;

const MAX_READ = 48_000;
const MAX_WRITE = 200_000;
const MAX_SHELL_OUTPUT = 20_000;

export type CellToolsOptions = {
  appRoot: string;
  /** Called after a change that may affect the preview. */
  onChange?: () => void;
};

export function createCellTools(options: CellToolsOptions): ToolRegistry {
  const root = resolve(options.appRoot);

  function inside(rel: unknown): { rel: string; target: string } {
    const value = typeof rel === "string" ? rel.trim() : "";
    if (value === "") throw new Error("path_required");
    if (value.startsWith("/") || value.includes("\0")) throw new Error("path_must_be_relative_to_app");
    const target = resolve(root, value);
    if (target !== root && !target.startsWith(root + sep)) throw new Error("path_outside_app");
    return { rel: relative(root, target) || ".", target };
  }

  const registry = new ToolRegistry();

  registry.register({
    name: "read",
    description: "读取 app/ 下的文件或目录。路径相对 app/，例如 index.html 或 .（列目录）。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: { path: { type: "string" } }
    },
    sideEffectLevel: "read",
    requiredScopes: [],
    execute: async (args) => {
      const { rel, target } = inside(args.path);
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
    description: "写入 app/ 下的文件；父目录不存在会自动创建。整文件覆盖，改局部请优先用 edit。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path", "content"],
      properties: { path: { type: "string" }, content: { type: "string" } }
    },
    sideEffectLevel: "write",
    requiredScopes: [],
    execute: async (args) => {
      const { rel, target } = inside(args.path);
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
    description: "在 app/ 下的文件里把 oldString 替换成 newString。oldString 必须恰好出现一次。",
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
      const { rel, target } = inside(args.path);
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
    description: "在 app/ 目录里运行一条 shell 命令，返回 stdout/stderr/exitCode。用于列文件、检查语法；不要用它改核心。",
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
