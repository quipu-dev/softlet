import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonObject } from "@softlet/kernel";
import { CELL_TOOL_NAMES, createCellTools } from "./tools.js";
import { JobService } from "./jobs.js";
import { createAttachmentStore } from "./attachments.js";

let root: string;
let jobs: JobService;

function setup(
  options: {
    shellForegroundMs?: number;
    onRestart?: (input: { resume: boolean; sessionId: string; turnId?: string }) => Promise<JsonObject>;
  } = {}
) {
  root = mkdtempSync(join(tmpdir(), "cell-tools-"));
  mkdirSync(join(root, "packages", "kernel", "src"), { recursive: true });
  mkdirSync(join(root, "packages", "probe"), { recursive: true });
  writeFileSync(join(root, "agent.json"), "{}\n");
  jobs = new JobService({ root });
  return createCellTools({
    cellRoot: root,
    jobs,
    sessionId: "test",
    ...(options.shellForegroundMs === undefined ? {} : { shellForegroundMs: options.shellForegroundMs }),
    ...(options.onRestart === undefined ? {} : { onRestart: options.onRestart }),
    attachments: createAttachmentStore(join(root, "data"))
  });
}

async function run(registry: ReturnType<typeof createCellTools>, name: string, args: Record<string, unknown>) {
  const tool = registry.get(name);
  if (tool === undefined) throw new Error(`missing tool ${name}`);
  return tool.execute(args as never, {} as never);
}

/** Call a tool with a context that carries an abort signal and a progress sink. */
async function runWith(
  registry: ReturnType<typeof createCellTools>,
  name: string,
  args: Record<string, unknown>,
  context: { abortSignal?: AbortSignal; reportProgress?: (event: Record<string, unknown>) => void }
) {
  const tool = registry.get(name);
  if (tool === undefined) throw new Error(`missing tool ${name}`);
  return tool.execute(args as never, context as never);
}

const delay = (ms: number): Promise<void> => new Promise((wait) => setTimeout(wait, ms));

afterEach(async () => {
  await jobs.shutdown();
  rmSync(root, { recursive: true, force: true });
});

describe("cell tools", () => {
  it("offers exactly the tools the prompt declares", () => {
    const tools = setup();
    expect(tools.describe().map((tool) => tool.name)).toEqual([...CELL_TOOL_NAMES]);
  });

  it("does not point the model at the removed app root", () => {
    const tools = setup();
    for (const tool of tools.describe()) expect(tool.description).not.toContain("app/");
  });

  it("writes and reads files relative to the cell root", async () => {
    const tools = setup();
    await run(tools, "write", { path: "packages/probe/index.html", content: "<h1>hi</h1>" });
    const read = (await run(tools, "read", { path: "packages/probe/index.html" })) as string;
    expect(read).toBe("<h1>hi</h1>");
    expect(readFileSync(join(root, "packages", "probe", "index.html"), "utf8")).toBe("<h1>hi</h1>");
  });

  it("reads a line range and points at the next offset", async () => {
    const tools = setup();
    const lines = Array.from({ length: 100 }, (_, index) => `Line ${index + 1}`).join("\n");
    writeFileSync(join(root, "packages", "probe", "long.txt"), lines);

    const read = (await run(tools, "read", { path: "packages/probe/long.txt", offset: 41, limit: 20 })) as string;
    expect(read).toContain("Line 41");
    expect(read).toContain("Line 60");
    expect(read).not.toContain("Line 40");
    expect(read).not.toContain("Line 61");
    expect(read).toContain("offset=61");
  });

  it("truncates by line count and points at the continuation", async () => {
    const tools = setup();
    const lines = Array.from({ length: 2100 }, (_, index) => `Line ${index + 1}`).join("\n");
    writeFileSync(join(root, "packages", "probe", "large.txt"), lines);

    const read = (await run(tools, "read", { path: "packages/probe/large.txt" })) as string;
    expect(read).toContain("Line 1\n");
    expect(read).toContain("Line 2000");
    expect(read).not.toContain("Line 2001");
    expect(read).toContain("offset=2001");
  });

  it("cuts a single line that exceeds the byte limit", async () => {
    const tools = setup();
    writeFileSync(join(root, "packages", "probe", "long-line.txt"), "x".repeat(60_000));

    const read = (await run(tools, "read", { path: "packages/probe/long-line.txt" })) as string;
    expect(read.startsWith("x".repeat(100))).toBe(true);
    expect(read).toContain("超过 50KB");
    expect(Buffer.byteLength(read.split("\n\n")[0] ?? "", "utf8")).toBeLessThanOrEqual(50 * 1024);
  });

  it("rejects a directory instead of listing it", async () => {
    const tools = setup();
    await expect(run(tools, "read", { path: "packages" })).rejects.toThrow("not_a_file");
  });

  it("edits exactly one occurrence", async () => {
    const tools = setup();
    writeFileSync(join(root, "packages", "probe", "a.txt"), "one two one");
    await expect(run(tools, "edit", { path: "packages/probe/a.txt", oldString: "one", newString: "1" })).rejects.toThrow("not_unique");
    writeFileSync(join(root, "packages", "probe", "a.txt"), "one two");
    await run(tools, "edit", { path: "packages/probe/a.txt", oldString: "two", newString: "2" });
    expect(readFileSync(join(root, "packages", "probe", "a.txt"), "utf8")).toBe("one 2");
  });

  it("lets the model edit the software itself", async () => {
    const tools = setup();
    await run(tools, "write", { path: "packages/kernel/src/index.ts", content: "export const x = 1;\n" });
    const read = (await run(tools, "read", { path: "packages/kernel/src/index.ts" })) as string;
    expect(read).toContain("export const x = 1;");
    await run(tools, "edit", { path: "agent.json", oldString: "{}", newString: '{"name":"x"}' });
    expect(readFileSync(join(root, "agent.json"), "utf8")).toBe('{"name":"x"}\n');
  });

  it("reaches another cell by absolute path", async () => {
    const tools = setup();
    const other = mkdtempSync(join(tmpdir(), "cell-other-"));
    try {
      mkdirSync(join(other, "packages"), { recursive: true });
      writeFileSync(join(other, "packages", "index.html"), "<h1>other</h1>");
      const read = (await run(tools, "read", { path: join(other, "packages", "index.html") })) as string;
      expect(read).toBe("<h1>other</h1>");
      await run(tools, "write", { path: join(other, "packages", "index.html"), content: "<h1>repaired</h1>" });
      expect(readFileSync(join(other, "packages", "index.html"), "utf8")).toBe("<h1>repaired</h1>");
      await run(tools, "edit", { path: join(other, "packages", "index.html"), oldString: "repaired", newString: "fixed" });
      expect(readFileSync(join(other, "packages", "index.html"), "utf8")).toBe("<h1>fixed</h1>");
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("walks out of the cell with a relative path too", async () => {
    const tools = setup();
    writeFileSync(join(root, "..", "sibling.txt"), "sibling");
    try {
      const read = (await run(tools, "read", { path: "../sibling.txt" })) as string;
      expect(read).toBe("sibling");
    } finally {
      rmSync(join(root, "..", "sibling.txt"), { force: true });
    }
    await expect(run(tools, "read", { path: "packages/missing.js" })).rejects.toThrow("not_found");
    await expect(run(tools, "read", { path: "" })).rejects.toThrow("path_required");
  });

  it("admits an image into the attachment store instead of pouring bytes into the log", async () => {
    const tools = setup();
    // 1×1 PNG.
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64"
    );
    writeFileSync(join(root, "packages", "probe", "dot.png"), png);
    const result = (await run(tools, "read", { path: "packages/probe/dot.png" })) as {
      kind: string;
      path: string;
      attachment: { id: string; mediaType: string; bytes: number; width: number; height: number };
    };
    expect(result.kind).toBe("image");
    expect(result.path).toBe("packages/probe/dot.png");
    expect(result.attachment.id).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(result.attachment.mediaType).toBe("image/webp");
    expect(result.attachment.width).toBe(1);
    expect(result.attachment.height).toBe(1);
  });

  it("runs shell commands from the cell root", async () => {
    const tools = setup();
    const result = (await run(tools, "shell", { command: "ls -1" })) as {
      exitCode: number;
      stdout: string;
      stderr: string;
      truncated: boolean;
    };
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("packages");
    expect(result.stdout).toContain("agent.json");
    expect(result.truncated).toBe(false);
  });

  it("keeps the shell tail and spills the full output", async () => {
    const tools = setup();
    const result = (await run(tools, "shell", {
      command: "for i in $(seq 1 2100); do echo line-$i; done"
    })) as { stdout: string; truncated: boolean; fullOutputPath?: string };
    expect(result.truncated).toBe(true);
    expect(result.stdout).toContain("line-2100");
    expect(result.stdout).not.toContain("line-1\n");
    expect(result.fullOutputPath).toBeDefined();
    const spill = result.fullOutputPath ?? "";
    const full = readFileSync(spill, "utf8");
    expect(full).toContain("line-1\n");
    expect(full).toContain("line-2100");
    rmSync(dirname(spill), { recursive: true, force: true });
  });

  it("keeps the tail of one long line", async () => {
    const tools = setup();
    const result = (await run(tools, "shell", {
      command: "head -c 60000 /dev/zero | tr '\\0' x"
    })) as { stdout: string; truncated: boolean; fullOutputPath?: string };
    expect(result.truncated).toBe(true);
    expect(result.stdout.length).toBeGreaterThan(0);
    expect(result.stdout.endsWith("x")).toBe(true);
    if (result.fullOutputPath !== undefined) rmSync(dirname(result.fullOutputPath), { recursive: true, force: true });
  });

  it("kills the whole process group when the turn is stopped", async () => {
    const tools = setup();
    const pgidFile = join(root, "pgid.txt");
    const controller = new AbortController();
    const pending = runWith(tools, "shell", { command: `echo $$ > "${pgidFile}"; sleep 30` }, {
      abortSignal: controller.signal
    }) as Promise<{ exitCode: number; aborted?: boolean }>;

    const deadline = Date.now() + 5000;
    while (!existsSync(pgidFile) && Date.now() < deadline) await delay(20);
    expect(existsSync(pgidFile)).toBe(true);
    const pgid = Number(readFileSync(pgidFile, "utf8").trim());
    expect(pgid).toBeGreaterThan(0);

    controller.abort();
    const result = await pending;
    expect(result.aborted).toBe(true);
    expect(result.exitCode).toBe(130);

    // bash alone would have been killed; the group is what a pipeline needs.
    await delay(300);
    expect(() => process.kill(-pgid, 0)).toThrow();
  });

  it("streams output while the command is still running", async () => {
    const tools = setup();
    const seen: string[] = [];
    const result = (await runWith(
      tools,
      "shell",
      { command: "for i in 1 2 3; do echo tick-$i; sleep 0.6; done" },
      { reportProgress: (event) => seen.push(String(event.text ?? "")) }
    )) as { stdout: string };
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.join("")).toContain("tick-1");
    expect(result.stdout).toContain("tick-3");
  });

  it("runs a background job by id and stops it", async () => {
    const tools = setup();
    const started = (await run(tools, "job", {
      action: "start",
      label: "轮询演示",
      command: "echo ready; for i in 1 2 3 4 5 6 7 8 9 10; do sleep 0.2; done"
    })) as { id: string; log: string; label?: string };
    expect(started.id).toMatch(/^job-/);
    expect(started.label).toBe("轮询演示");
    expect(existsSync(join(root, started.log))).toBe(true);

    let tail = "";
    const deadline = Date.now() + 4000;
    while (!tail.includes("ready") && Date.now() < deadline) {
      await delay(50);
      const read = (await run(tools, "job", { action: "read", id: started.id })) as { tail: string; status: string };
      tail = read.tail;
    }
    expect(tail).toContain("ready");

    const listed = (await run(tools, "job", { action: "list" })) as {
      jobs: Array<{ id: string; status: string; label?: string }>;
    };
    expect(listed.jobs.map((job) => job.id)).toContain(started.id);
    expect(listed.jobs.find((job) => job.id === started.id)?.label).toBe("轮询演示");

    const stopped = (await run(tools, "job", { action: "stop", id: started.id })) as { stopped: boolean };
    expect(stopped.stopped).toBe(true);
    const after = (await run(tools, "job", { action: "read", id: started.id })) as { status: string };
    expect(after.status).toBe("stopped");
  });

  it("promotes a slow shell to a background job and waits for it", async () => {
    const tools = setup({ shellForegroundMs: 120 });
    const promoted = (await run(tools, "shell", { command: "sleep 0.4; echo done" })) as {
      background?: boolean;
      jobId?: string;
      tail?: string;
    };
    expect(promoted.background).toBe(true);
    expect(promoted.jobId).toMatch(/^job-/);

    const waited = (await run(tools, "job", {
      action: "wait",
      id: promoted.jobId,
      timeoutSeconds: 3
    })) as { settled: boolean; status: string; tail: string; exitCode: number };
    expect(waited.settled).toBe(true);
    expect(waited.status).toBe("exited");
    expect(waited.exitCode).toBe(0);
    expect(waited.tail).toContain("done");
  });

  it("keeps a job across tool instances (it belongs to the host, not the run)", async () => {
    const tools = setup();
    const started = (await run(tools, "job", {
      action: "start",
      command: "sleep 0.4; echo later"
    })) as { id: string };

    const nextTurn = createCellTools({
      cellRoot: root,
      jobs,
      sessionId: "test",
      attachments: createAttachmentStore(join(root, "data"))
    });
    const read = (await run(nextTurn, "job", { action: "read", id: started.id })) as { status: string };
    expect(read.status).toBe("running");
    await run(nextTurn, "job", { action: "stop", id: started.id });
  });

  it("reports a running job when wait hits its own deadline", async () => {
    const tools = setup();
    const started = (await run(tools, "job", {
      action: "start",
      command: "sleep 2"
    })) as { id: string };
    const waited = (await run(tools, "job", {
      action: "wait",
      id: started.id,
      timeoutSeconds: 1
    })) as { settled: boolean; status: string };
    expect(waited.settled).toBe(false);
    expect(waited.status).toBe("running");
    await run(tools, "job", { action: "stop", id: started.id });
  });

  it("asks the host to restart and continues the turn by default", async () => {
    const calls: Array<{ resume: boolean; sessionId: string; turnId?: string }> = [];
    const tools = setup({
      onRestart: async (input) => {
        calls.push(input);
        return { ok: true, restarting: true };
      }
    });
    expect(await run(tools, "restart", {})).toMatchObject({ ok: true, restarting: true });
    await run(tools, "restart", { resume: false });
    expect(calls).toEqual([
      { resume: true, sessionId: "test" },
      { resume: false, sessionId: "test" }
    ]);
  });

  it("stops a command at the requested timeout", async () => {
    const tools = setup();
    const started = Date.now();
    const result = (await run(tools, "shell", { command: "sleep 2", timeout: 0.05 })) as {
      exitCode: number;
      timedOut?: boolean;
    };
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(124);
    expect(Date.now() - started).toBeLessThan(1500);
  });
});
