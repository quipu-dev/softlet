/**
 * What a tool row's body shows: the data a tool returned, split into the parts
 * a reader can actually use. The host stores a result as one JSON string; this
 * module is the only place that decides how to present it.
 *
 * It is pure and works on what the session kept, so a live row and a reloaded
 * row render the same. The raw text is still carried along: a known tool may
 * gain a field, and an unknown one has nothing better than its own shape.
 */
import { jobStatusLabel } from "./jobs.js";
import type { JobStatus } from "./types.js";

export type ToolSection = {
  label: string;
  text: string;
  kind: "text" | "code" | "meta";
  /** An error or stderr block; the reader should notice it. */
  tone?: "warn";
};

export type ToolView = {
  input: ToolSection[];
  output: ToolSection[];
  /** Lossless input/result text for the disclosure; empty when there is none. */
  raw: string;
};

/** The shape this module needs; `ToolRow` from the transcript satisfies it. */
export type ToolViewInput = {
  name: string;
  arguments: unknown;
  preview?: string;
  ok?: boolean;
};

function recordOf(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function pretty(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return "";
  }
}

function facts(parts: Array<string | undefined>): string {
  return parts.filter((part): part is string => part !== undefined && part !== "").join(" · ");
}

/** Tool results are JSON strings; keep the parse local so callers stay simple. */
function parsePreview(preview: string | undefined): Record<string, unknown> | undefined {
  if (preview === undefined || preview === "") return undefined;
  try {
    return recordOf(JSON.parse(preview));
  } catch {
    return undefined;
  }
}

function meta(label: string, text: string): ToolSection {
  return { label, kind: "meta", text };
}

function genericArguments(arguments_: Record<string, unknown>): ToolSection[] {
  const out: ToolSection[] = [];
  for (const [key, value] of Object.entries(arguments_)) {
    if (typeof value === "string") {
      out.push({ label: key, kind: value.includes("\n") || value.length > 80 ? "code" : "meta", text: value });
    } else if (typeof value === "number" || typeof value === "boolean") {
      out.push(meta(key, String(value)));
    } else {
      out.push({ label: key, kind: "code", text: pretty(value) });
    }
  }
  return out;
}

function inputSections(name: string, arguments_: Record<string, unknown>): ToolSection[] {
  switch (name) {
    case "read": {
      const out: ToolSection[] = [];
      const path = stringOf(arguments_.path);
      if (path !== undefined) out.push(meta("路径", path));
      const range = facts([
        typeof arguments_.offset === "number" ? `offset ${arguments_.offset}` : undefined,
        typeof arguments_.limit === "number" ? `limit ${arguments_.limit}` : undefined
      ]);
      if (range !== "") out.push(meta("范围", range));
      return out;
    }
    case "write": {
      const out: ToolSection[] = [];
      const path = stringOf(arguments_.path);
      if (path !== undefined) out.push(meta("路径", path));
      const content = typeof arguments_.content === "string" ? arguments_.content : undefined;
      if (content !== undefined) out.push({ label: "内容", kind: "code", text: content });
      return out;
    }
    case "edit": {
      const out: ToolSection[] = [];
      const path = stringOf(arguments_.path);
      if (path !== undefined) out.push(meta("路径", path));
      const before = typeof arguments_.oldString === "string" ? arguments_.oldString : undefined;
      if (before !== undefined) out.push({ label: "替换前", kind: "code", text: before });
      const after = typeof arguments_.newString === "string" ? arguments_.newString : undefined;
      if (after !== undefined) out.push({ label: "替换后", kind: "code", text: after });
      return out;
    }
    case "shell": {
      const out: ToolSection[] = [];
      const command = stringOf(arguments_.command);
      if (command !== undefined) out.push({ label: "命令", kind: "code", text: command });
      const timeout = typeof arguments_.timeout === "number" ? arguments_.timeout : undefined;
      if (timeout !== undefined) out.push(meta("超时", `${timeout} 秒`));
      return out;
    }
    case "job": {
      const out: ToolSection[] = [];
      const action = stringOf(arguments_.action);
      if (action !== undefined) out.push(meta("动作", action));
      const id = stringOf(arguments_.id);
      if (id !== undefined) out.push(meta("任务", id));
      const command = stringOf(arguments_.command);
      if (command !== undefined) out.push({ label: "命令", kind: "code", text: command });
      return out;
    }
    case "apply":
    case "restart":
      return [];
    default:
      return genericArguments(arguments_);
  }
}

function jobList(result: Record<string, unknown>): ToolSection[] | undefined {
  if (!Array.isArray(result.jobs)) return undefined;
  const lines = result.jobs.map((entry) => {
    const job = recordOf(entry);
    if (job === undefined) return pretty(entry);
    const status = stringOf(job.status);
    const name = status === undefined ? "" : `${jobStatusLabel(status as JobStatus)} · `;
    return `${name}${stringOf(job.label) ?? stringOf(job.command) ?? ""}`;
  });
  return [{ label: "任务", kind: "code", text: lines.join("\n") }];
}

function outputSections(
  name: string,
  result: Record<string, unknown> | undefined,
  preview: string,
  ok: boolean | undefined
): ToolSection[] {
  if (result === undefined) {
    if (preview === "") return [];
    return [{ label: ok === false ? "错误" : "输出", kind: "text", text: preview, ...(ok === false ? { tone: "warn" } : {}) }];
  }

  switch (name) {
    case "read": {
      // `read` returns the file itself; the result is already the text.
      return preview === "" ? [] : [{ label: "内容", kind: "code", text: preview }];
    }
    case "write": {
      return [meta("写入", `${typeof result.bytes === "number" ? `${result.bytes} 字节` : "完成"}`)];
    }
    case "edit": {
      const replaced = typeof result.replaced === "number" ? `${result.replaced} 处` : "完成";
      return [meta("替换", replaced)];
    }
    case "shell": {
      if (result.background === true) return [];
      const out: ToolSection[] = [];
      const status = facts([
        typeof result.exitCode === "number" ? `退出码 ${result.exitCode}` : undefined,
        result.timedOut === true ? "超时结束" : undefined,
        result.aborted === true ? "已中止" : undefined,
        result.truncated === true ? "输出已截断" : undefined
      ]);
      if (status !== "") out.push(meta("结果", status));
      const stdout = stringOf(result.stdout);
      const stderr = stringOf(result.stderr);
      if (stdout !== undefined) out.push({ label: "stdout", kind: "code", text: stdout });
      if (stderr !== undefined) out.push({ label: "stderr", kind: "code", text: stderr, tone: "warn" });
      if (stdout === undefined && stderr === undefined) out.push({ label: "输出", kind: "text", text: "（没有输出）" });
      const full = stringOf(result.fullOutputPath);
      if (full !== undefined) out.push(meta("完整输出", full));
      return out;
    }
    case "job": {
      const listed = jobList(result);
      if (listed !== undefined) return listed;
      const out: ToolSection[] = [];
      const status = stringOf(result.status);
      const summary = facts([
        status === undefined ? undefined : jobStatusLabel(status as JobStatus),
        typeof result.exitCode === "number" ? `退出 ${result.exitCode}` : undefined,
        stringOf(result.signal),
        typeof result.bytes === "number" ? `${result.bytes} 字节` : undefined,
        result.settled === false ? "仍在运行" : undefined,
        result.aborted === true ? "等待被中止" : undefined
      ]);
      const id = stringOf(result.id);
      if (id !== undefined) out.push(meta("任务", id));
      if (summary !== "") out.push(meta("状态", summary));
      if (typeof result.pid === "number") out.push(meta("pid", String(result.pid)));
      const log = stringOf(result.log);
      if (log !== undefined) out.push(meta("日志", log));
      const tail = stringOf(result.tail) ?? stringOf(result.text);
      if (tail !== undefined) out.push({ label: "日志", kind: "code", text: tail });
      const note = stringOf(result.note);
      if (note !== undefined) out.push({ label: "说明", kind: "text", text: note });
      return out;
    }
    case "apply": {
      const out: ToolSection[] = [meta("构建", result.ok === true ? "成功" : "失败")];
      const log = stringOf(result.log);
      out.push({ label: "构建日志", kind: "code", text: log ?? "（没有日志）", ...(result.ok === true ? {} : { tone: "warn" }) });
      return out;
    }
    case "restart":
      return [meta("重启", "已请求重启")];
    default:
      return [{ label: "结果", kind: "code", text: pretty(result), ...(ok === false ? { tone: "warn" } : {}) }];
  }
}

function rawSections(input: ToolViewInput, result: Record<string, unknown> | undefined): string {
  const parts: string[] = [];
  const arguments_ = recordOf(input.arguments);
  if (arguments_ !== undefined && Object.keys(arguments_).length > 0) {
    parts.push(`输入\n${pretty(arguments_)}`);
  }
  // A plain error or a file's text is already the body; repeating it here would
  // only add noise. JSON-shaped results keep a lossless copy.
  if (input.preview !== undefined && input.preview !== "" && result !== undefined && input.name !== "read") {
    parts.push(`输出（原始）\n${pretty(result)}`);
  }
  return parts.join("\n\n");
}

export function toolViewOf(input: ToolViewInput): ToolView {
  const arguments_ = recordOf(input.arguments) ?? {};
  const preview = input.preview ?? "";
  const result = parsePreview(input.preview);
  return {
    input: inputSections(input.name, arguments_),
    output: outputSections(input.name, result, preview, input.ok),
    raw: rawSections(input, result)
  };
}
