/**
 * The cell host: one HTTP server, one conversation, one editable software.
 *
 * Edits go straight into the cell. The host keeps serving, records the
 * conversation as messages, and lets errors surface; it does not judge whether
 * a change was correct.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createNetServer } from "node:net";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createReadStream, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SessionFormatMismatch,
  createSession,
  currentSession,
  deleteSession,
  listSessions,
  openSession,
  setCurrentSession,
  type SessionFile
} from "@softlet/session";
import { parseModelProfile, type ImageRef } from "@softlet/planner";
import type { JsonObject } from "@softlet/kernel";
import { historyItems } from "./history.js";
import { JobService, type JobSummary } from "./jobs.js";
import { parsePort, readManifest, type CellManifest } from "./models.js";
import {
  clearConfigModel,
  configPath,
  readConfig,
  resolveCellProfile,
  writeConfigModel,
  writeConfigPort,
  type CellConfig,
  type ProfileSource
} from "./config.js";
import {
  checkSelection,
  configHome,
  readCatalog,
  readMachineDefault,
  readSettings,
  writeMachineSettings,
  type MachineDefault,
  type ThinkingLevel
} from "./machine.js";
import { credentialName, resolveCredential, type Credential } from "./credentials.js";
import { CellRunner, type CellProfile } from "./runner.js";
import {
  canResume,
  danglingCalls,
  INTERRUPTED_RESULT,
  isOpen,
  isResumable,
  lastTurn,
  MAX_AUTO_RESUME,
  MAX_FORCE_RESUME,
  resumeCount,
  resumeLimit,
  type ResumeMode,
  type ResumeReason,
  type TurnState
} from "./turn.js";
import {
  resumeModeFor,
  readRestartIntent,
  removeRestartIntent,
  writeRestartIntent,
  type RestartResume,
  type RestartTurnRef
} from "./restart.js";
import { trailingDraft } from "./conversation.js";
import { SessionInbox } from "./inbox.js";
import { buildContract } from "./contract.js";
import { CELL_TOOL_NAMES, SHELL_FOREGROUND_SECONDS, type ApplyResult } from "./tools.js";
import { createAttachmentStore } from "./attachments.js";
import { checkRequest } from "./request-guard.js";

// The launcher exports this; `pnpm dev` runs from the cell root, which is the
// same thing.
const CELL_ROOT = process.env.SOFTLET_CELL_ROOT ?? process.cwd();
const manifestPath = join(CELL_ROOT, "agent.json");
let manifest: CellManifest = readManifest(manifestPath);
/** Identity is immutable; `manifest.name` is a label. */
const cellId = manifest.id ?? "";
// Port and model are this machine's, not the software's: they live beside the
// manifest in a gitignored file, so saving settings never dirties the tree.
const localConfigPath = configPath(CELL_ROOT);
let localConfig: CellConfig = readConfig(localConfigPath);
if (manifest.runtime?.port !== undefined || manifest.model !== undefined) {
  console.warn("[cell] agent.json 的 runtime.port / model 已不再读取；请迁移到 config.json");
}
// Artifact layout: `<cell>/dist/cell-host/shell`. A source checkout has no
// shell until it is built; `pnpm dev:shell` serves it from Vite instead.
const builtShell = join(CELL_ROOT, "dist", "cell-host", "shell");
const shellRoot =
  process.env.SOFTLET_SHELL_ROOT ?? (existsSync(builtShell) ? builtShell : join(dirname(fileURLToPath(import.meta.url)), "shell"));
const dataDir = process.env.SOFTLET_HOME ?? join(CELL_ROOT, manifest.data ?? "data");
/** Pictures the model has seen live here, immutably; `data/` is the cell's memory. */
const attachments = createAttachmentStore(dataDir);
/** Processes outlive turns and belong to the host, not to one run. */
const jobs = new JobService({ root: CELL_ROOT, onSettled: (job) => notifyJob(job) });

/**
 * Tell the session that started a job that it finished.
 *
 * The entry is written into the log either way, so a turn that is not running
 * reads it from its history on the next turn, and one that is running gets it
 * with its next request. Nothing is woken up: a finished task is not a reason
 * to spend tokens on a turn nobody asked for.
 */
function notifyJob(job: JobSummary): void {
  if (!job.visible) return;
  let target: SessionFile;
  try {
    target = sessionOf(job.sessionId);
  } catch {
    return;
  }
  const active = turns.get(job.sessionId);
  inboxOf(target).deliverEvent(target, {
    block: "job",
    text: jobEvent(job),
    ...(active === undefined ? {} : { turnId: active.turnId })
  });
}

/** How much of a finished job's output rides along with its notice. */
const JOB_EVENT_BYTES = 2048;

/** One finished job as a context block: what it was, how it ended, its tail. */
function jobEvent(job: JobSummary): string {
  const status =
    job.status === "exited" ? "已结束" : job.status === "stopped" ? "被停止" : "失败（未能正常启动）";
  const code = job.exitCode === undefined ? "" : `，退出码 ${job.exitCode}`;
  const label = job.label === undefined ? "" : `「${job.label}」`;
  const lines = [`后台任务 ${job.id}${label} ${status}${code}。`];
  let tail = "";
  try {
    tail = jobs.readTail(job.id, JOB_EVENT_BYTES).tail;
  } catch {
    // The roster may have evicted it already; the notice still stands.
  }
  if (tail !== "") {
    lines.push("", "输出尾部：", tail.trimEnd());
    if (job.bytes > JOB_EVENT_BYTES) {
      lines.push(`（共 ${job.bytes} 字节，这里只有尾部；完整内容用 job read ${job.id}）`);
    }
  }
  return `<softlet:event kind="job">\n${lines.join("\n")}\n</softlet:event>`;
}
const port = Number(process.env.PORT ?? localConfig.port ?? 0);

/**
 * One in-memory `SessionFile` per session. Opening a second instance of the
 * same file would give two record caches two different views of the log; the
 * registry is the single writer.
 */
const sessions = new Map<string, SessionFile>();
function register(file: SessionFile): SessionFile {
  sessions.set(file.id, file);
  return file;
}
let session = register(currentSession(dataDir, manifest.name));
// A boot is where someone notices weeks-old memory: say which files this build
// cannot read, and say that they were left alone. No action is offered here.
for (const summary of listSessions(dataDir)) {
  if (summary.state === "ok") continue;
  const why = summary.state === "unreadable-format" ? `format "${summary.format ?? "unknown"}" is not this build's` : "header unreadable";
  console.warn(`session ${summary.id}: ${why}; not opened, not modified`);
}

/** The session a request names, or the current one when it names none. */
function sessionOf(id: unknown): SessionFile {
  if (typeof id !== "string" || id === "") {
    session.refresh();
    return session;
  }
  const known = sessions.get(id);
  if (known !== undefined) {
    // Another generation may have appended after this one cached the file.
    known.refresh();
    return known;
  }
  try {
    return register(openSession(dataDir, id));
  } catch (error) {
    if (error instanceof SessionFormatMismatch) throw new HttpError(409, error.message);
    throw new HttpError(404, "session_not_found");
  }
}

/** The page's copy of a job: no internal `visible` flag. */
function jobView(job: JobSummary): Record<string, unknown> {
  return {
    id: job.id,
    command: job.command,
    ...(job.label === undefined ? {} : { label: job.label }),
    origin: job.origin,
    sessionId: job.sessionId,
    status: job.status,
    pid: job.pid,
    startedAt: job.startedAt,
    bytes: job.bytes,
    ...(job.turnId === undefined ? {} : { turnId: job.turnId }),
    ...(job.endedAt === undefined ? {} : { endedAt: job.endedAt }),
    ...(job.exitCode === undefined ? {} : { exitCode: job.exitCode }),
    ...(job.signal === undefined ? {} : { signal: job.signal })
  };
}

/** The port actually bound; 0 until `listen` reports it. */
let actualPort = 0;

/** Is anything else able to take this port right now? */
async function portIsFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const probe = createNetServer();
    probe.once("error", () => done(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => done(true)));
  });
}

const configHomePath = configHome();
let machine: MachineDefault = readMachineDefault(configHomePath);
let resolution = resolveCellProfile(localConfig, machine);
let profile: CellProfile = resolution.profile;
/** Where the active profile came from; `code` means the built-in official route. */
let modelSource: ProfileSource = resolution.source;
/** Present when the machine default or the cell pin cannot be used. */
let profileError: string | undefined = resolution.error;
let credential: Credential = resolveCredential(profile, configHomePath);
let apiKey = credential.value;
const run = promisify(execFile);
/** Bumped after a successful rebuild; the page watches it and reloads. */
let revision = 0;
/**
 * Identifies this process. A page compares it across polls: a different value
 * means a new generation is serving, which is the only reliable restart signal
 * (the revision counter restarts at zero with every process).
 */
const bootId = randomUUID();
/**
 * The exit code the launcher treats as "rebuild and come back". Started by
 * anything else, this is simply how the process ends.
 */
const RESTART_EXIT = 75;

/**
 * One active turn per session. Different sessions run at the same time; the
 * same session never does. This is a correctness boundary, not a concurrency
 * limit: every open turn is restored after a restart.
 */
type ActiveTurn = {
  controller: AbortController;
  turnId: string;
  startedAt: number;
  /** A restart tool asked this turn to stop so the new generation continues it. */
  restartRequested?: boolean;
};
const turns = new Map<string, ActiveTurn>();
/**
 * One inbox per session, created on demand and kept across turns: a message the
 * reader typed mid-turn outlives the turn it was typed in.
 */
const inboxes = new Map<string, SessionInbox>();

function inboxOf(target: SessionFile): SessionInbox {
  const held = inboxes.get(target.id);
  if (held !== undefined) return held;
  const created = new SessionInbox();
  inboxes.set(target.id, created);
  return created;
}

/**
 * Rebuild the artifacts through the launcher and report what happened. The
 * running process keeps the old code, so a server change still needs a restart;
 * what this buys is that the *page* can pick up a new shell on demand.
 */
/** Enough types for a transcript preview; anything else is offered as bytes. */
const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8"
};

const activeBuilds = new Set<AbortController>();

function abortBuilds(): void {
  for (const controller of activeBuilds) controller.abort();
  activeBuilds.clear();
}

async function runBuild(): Promise<ApplyResult> {
  const controller = new AbortController();
  activeBuilds.add(controller);
  try {
    const { stdout, stderr } = await run(process.execPath, [join(CELL_ROOT, "start.js"), "--build-only"], {
      cwd: CELL_ROOT,
      timeout: 180_000,
      maxBuffer: 8 * 1024 * 1024,
      signal: controller.signal
    });
    revision += 1;
    return { ok: true, revision, log: `${stdout}${stderr}`.slice(-4000) };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message?: string };
    const log = `${failure.stdout ?? ""}${failure.stderr ?? ""}`.slice(-4000);
    return { ok: false, revision, log: log === "" ? String(failure.message ?? error) : log };
  } finally {
    activeBuilds.delete(controller);
  }
}

/**
 * Builds are a global write path: two `start.js --build-only` runs would
 * replace `dist/` under each other. Calls queue behind the previous one, so
 * every turn's `apply` tool gets a complete build and a truthful log.
 */
let buildQueue: Promise<unknown> = Promise.resolve();
function applyBuild(): Promise<ApplyResult> {
  const next = buildQueue.then(runBuild);
  buildQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

/**
 * The restart tool's host side. The marker and the exit belong to the host, so
 * the tool cannot forget them; the small delay lets the kernel record this
 * tool's observation before the process leaves.
 */
async function restartFromTool(input: {
  resume: boolean;
  sessionId: string;
  turnId?: string;
}): Promise<JsonObject> {
  const resume: RestartResume = input.resume ? "force" : "auto";
  const scope: RestartTurnRef[] =
    resume === "force" && input.turnId !== undefined
      ? [{ session: input.sessionId, turnId: input.turnId }]
      : [];
  writeRestartIntent(CELL_ROOT, { requestedAt: new Date().toISOString(), resume, turns: scope });
  const active = turns.get(input.sessionId);
  const target =
    active !== undefined && (input.turnId === undefined || active.turnId === input.turnId)
      ? active
      : undefined;
  if (target !== undefined) {
    target.restartRequested = true;
    // The kernel records this tool's observation in the current microtask
    // chain; the next macrotask stops the run before it asks the model for
    // another step in a generation that is already leaving.
    setTimeout(() => target.controller.abort(), 0);
  }
  setTimeout(() => {
    abortBuilds();
    void jobs.shutdown().finally(() => process.exit(RESTART_EXIT));
  }, 500);
  return {
    ok: true,
    restarting: true,
    resume,
    note:
      resume === "force"
        ? "重启中；新进程会继续这个回合，不需要再发一次。"
        : "重启中；这个回合会按普通中断处理。"
  };
}

let runner = new CellRunner({
  name: manifest.name,
  apiKey,
  profile,
  jobs,
  onApply: applyBuild,
  onRestart: restartFromTool,
  attachments
});

function rebuildRunner(): void {
  runner = new CellRunner({
    name: manifest.name,
    apiKey,
    profile,
    jobs,
    onApply: applyBuild,
    onRestart: restartFromTool,
    attachments
  });
}

/**
 * Re-read the key for the active profile. Running this before every turn is
 * what makes an exported variable or a freshly written `credentials.env`
 * visible without a restart; a saved profile only takes effect this way too.
 */
function refreshCredential(): void {
  if (profileError !== undefined) {
    // Never show the official key as "configured" when the selected profile is
    // unusable: the host is not going to use it.
    credential = { status: "missing", source: "none", message: profileError };
    apiKey = undefined;
    rebuildRunner();
    return;
  }
  credential = resolveCredential(profile, configHomePath);
  apiKey = credential.value;
  rebuildRunner();
}

/** Re-read the cell pin and the machine default, then the key. */
function refreshModel(): void {
  localConfig = readConfig(localConfigPath);
  machine = readMachineDefault(configHomePath);
  resolution = resolveCellProfile(localConfig, machine);
  profile = resolution.profile;
  modelSource = resolution.source;
  profileError = resolution.error;
  refreshCredential();
}

/** Chat is possible only when the profile resolved and its named key exists. */
function modelReady(): boolean {
  return profileError === undefined && apiKey !== undefined;
}

/** The human-readable reason chat is off, or undefined when it is on. */
function modelUnavailable(): string | undefined {
  if (profileError !== undefined) return profileError;
  if (apiKey === undefined) {
    return credential.message ?? (credential.name === undefined ? "模型 profile 不可用" : `缺少密钥 ${credential.name}`);
  }
  return undefined;
}

/** Why the log says this turn stopped, for the continuation notice. */
function interruptionReason(turn: TurnState, mode: ResumeMode): ResumeReason {
  if (turn.end?.reason === "user") return "user";
  // A manual resume after a budget stopped the automatic one is its own case:
  // the model should know it is not simply being retried again. Check it before
  // the stored crash/restart reason, which is the state a spent budget leaves.
  if (mode === "manual" && (turn.autoResumes >= MAX_AUTO_RESUME || turn.forceResumes >= MAX_FORCE_RESUME)) {
    return "limit";
  }
  if (turn.end?.reason === "restart") return "restart";
  if (turn.end?.reason === "crash") return "crash";
  if (turn.interrupted === "restart") return "restart";
  if (turn.interrupted === "crash") return "crash";
  return "unknown";
}

/**
 * Continue an interrupted turn, without a reader attached. Events are still
 * recorded in the session, so a page that polls `/api/history` sees the run.
 *
 * Every open turn gets its own task; one failure must not stop the others.
 */
async function resumeTurn(file: SessionFile, turn: TurnState, mode: ResumeMode): Promise<void> {
  refreshCredential();
  if (turns.has(file.id) || !modelReady()) return;
  const controller = new AbortController();
  turns.set(file.id, { controller, turnId: turn.turnId, startedAt: Date.now() });
  const reason = interruptionReason(turn, mode);
  const counted = mode !== "manual";
  const modeAttempt = counted ? resumeCount(turn, mode) + 1 : undefined;
  let limit = counted ? resumeLimit(mode) : undefined;
  let budget: "auto" | "force" | undefined;
  if (reason === "limit") {
    budget = turn.forceResumes >= MAX_FORCE_RESUME ? "force" : "auto";
    limit = resumeLimit(budget);
  }
  try {
    await runner.run(turn.text, {
      session: file,
      cellRoot: CELL_ROOT,
      emit: () => {},
      signal: controller.signal,
      turnId: turn.turnId,
      inbox: inboxOf(file),
      interruptedReason: () => (turns.get(file.id)?.restartRequested === true ? "restart" : "user"),
      resume: {
        turnId: turn.turnId,
        attempt: turn.attempts + 1,
        mode,
        reason,
        hasDraft: trailingDraft(file.records()) !== "",
        ...(modeAttempt === undefined ? {} : { modeAttempt }),
        ...(limit === undefined ? {} : { limit }),
        ...(budget === undefined ? {} : { budget })
      }
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[cell] resume of ${turn.turnId} in ${file.id} failed: ${message}`);
    file.append("message/notice", { text: `续跑中止：${message}` }, { eventId: `${turn.turnId}:resume-error` });
    // `run` normally closes the turn; an error before it did leaves it open,
    // which would make the next boot resume it again. Close it here.
    const after = lastTurn(file.records());
    if (after !== undefined && isOpen(after)) {
      file.append(
        "turn/end",
        { turnId: after.turnId, status: "failed", reason: "error" },
        { eventId: `${after.turnId}:end` }
      );
    }
  } finally {
    turns.delete(file.id);
  }
}

/**
 * A turn the process did not finish is an interrupt, not a silence: close it
 * with a reason so the log says what happened, then continue every open turn
 * that was cut off by the host rather than stopped by the reader.
 *
 * The restart marker is written by `POST /api/restart` before the process
 * exits; without it the next boot cannot tell a requested restart from a crash.
 * All tasks start together — no queue, no global cap. The set of open turns is
 * the state the user had; the host restores it, it does not choose among it.
 */
async function reclaimInterruptedTurns(): Promise<void> {
  // Read the intent before deciding anything: its existence means a requested
  // restart, and a fresh `force` names the turns that must continue past the
  // automatic budget. It is one-shot: the next boot does not inherit it.
  const intent = readRestartIntent(CELL_ROOT);
  const reason: "restart" | "crash" = intent === undefined ? "crash" : "restart";

  for (const summary of listSessions(dataDir)) {
    let file: SessionFile;
    try {
      file = sessions.get(summary.id) ?? register(openSession(dataDir, summary.id));
    } catch (error) {
      console.warn(`[cell] cannot open session ${summary.id}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    // A generation that was still leaving may have appended after this one
    // cached the file; recovery has to judge the log on disk, not the cache.
    file.refresh();

    let turn = lastTurn(file.records());
    if (turn === undefined) continue;
    if (isOpen(turn)) {
      // The process died mid-batch: those calls will never report back, so the
      // log gets their ending here — otherwise the page shows them running forever.
      for (const call of danglingCalls(file.records())) {
        file.append("tool/result", {
          ...(call.toolCallId === undefined ? {} : { toolCallId: call.toolCallId }),
          name: call.name,
          ok: false,
          preview: INTERRUPTED_RESULT
        });
      }
      file.append("turn/interrupt", { turnId: turn.turnId, reason }, { eventId: `${turn.turnId}:interrupt` });
      file.append(
        "turn/end",
        { turnId: turn.turnId, status: "interrupted", reason },
        { eventId: `${turn.turnId}:end` }
      );
      turn = lastTurn(file.records()) ?? turn;
    }
    if (!isResumable(turn)) continue;
    // A stop is the reader's brake: it is resumable by hand, never on boot.
    if (turn.end?.reason === "user") continue;
    // `force` is scoped to the turns that were active when the restart was
    // asked for; every other open turn is an ordinary interruption.
    const mode: ResumeMode = resumeModeFor(intent, summary.id, turn.turnId);
    const budget = canResume(turn, mode);
    if (!budget.ok) {
      const eventId =
        mode === "force" ? `${turn.turnId}:resume-force-limit` : `${turn.turnId}:resume-limit`;
      file.append(
        "turn/abandon",
        { turnId: turn.turnId, reason: "limit" },
        { eventId: `${turn.turnId}:abandon:${file.records().length}` }
      );
      file.append(
        "message/notice",
        {
          text:
            mode === "force"
              ? `强制续跑已停止：这个回合已经强制续跑 ${budget.limit} 次。可以手动继续。`
              : `自动续跑已停止：这个回合已经自动续跑 ${budget.limit} 次。可以手动继续。`
        },
        { eventId }
      );
      continue;
    }
    refreshCredential();
    if (!modelReady()) {
      file.append(
        "turn/abandon",
        { turnId: turn.turnId, reason: "model_unavailable" },
        { eventId: `${turn.turnId}:abandon:${file.records().length}` }
      );
      file.append(
        "message/notice",
        {
          text: `${mode === "force" ? "强制续跑" : "自动续跑"}跳过：${modelUnavailable() ?? "模型不可用"}`
        },
        { eventId: `${turn.turnId}:resume-no-key` }
      );
      continue;
    }
    console.log(
      `[cell] continuing interrupted turn ${turn.turnId} in ${summary.id} (${mode} ${resumeCount(turn, mode) + 1}/${resumeLimit(mode) ?? "∞"})`
    );
    void resumeTurn(file, turn, mode);
  }
  if (intent !== undefined) removeRestartIntent(CELL_ROOT);
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2"
};

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/** Read an upload body into one buffer; images are bounded before decoding. */
async function readBinary(req: IncomingMessage, limit: number): Promise<Buffer> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new HttpError(413, "body_too_large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 1_000_000) throw new HttpError(413, "body_too_large");
    chunks.push(buffer);
  }
  if (size === 0) return undefined;
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    throw new HttpError(400, "invalid_json");
  }
}

function realInside(root: string, target: string): boolean {
  const base = realpathSync(root);
  let real: string;
  try {
    real = realpathSync(target);
  } catch {
    return false;
  }
  return real === base || real.startsWith(base + sep);
}

function staticFile(root: string, pathname: string): string | undefined {
  if (!existsSync(root)) return undefined;
  const relative = normalize(pathname === "/" ? "index.html" : pathname.replace(/^\/+/, ""));
  const target = resolve(join(root, relative));
  if (target !== resolve(root) && !target.startsWith(resolve(root) + sep)) return undefined;
  if (existsSync(target) && statSync(target).isFile() && realInside(root, target)) return target;
  // Hash routing: every unknown path is the shell itself.
  const index = join(root, "index.html");
  return existsSync(index) && realInside(root, index) ? index : undefined;
}

/** Stream one file; a delete or replace between stat and open must not kill the host. */
async function streamFile(
  res: ServerResponse,
  file: string,
  headers: Record<string, string>
): Promise<void> {
  res.writeHead(200, headers);
  try {
    await pipeline(createReadStream(file), res);
  } catch {
    if (!res.destroyed) res.destroy();
  }
}

async function serveFile(file: string | undefined, res: ServerResponse): Promise<void> {
  if (file === undefined) {
    send(res, 404, { error: "not_found" });
    return;
  }
  await streamFile(res, file, {
    "content-type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
    "cache-control": "no-store"
  });
}

/** A thrown run still leaves a closed turn: no later boot may resume it. */
function closeFailedTurn(file: SessionFile, message: string): void {
  file.append("message/notice", { text: `这一轮中止：${message}` });
  const open = lastTurn(file.records());
  if (open === undefined || !isOpen(open)) return;
  for (const call of danglingCalls(file.records())) {
    file.append("tool/result", {
      ...(call.toolCallId === undefined ? {} : { toolCallId: call.toolCallId }),
      name: call.name,
      ok: false,
      preview: INTERRUPTED_RESULT
    });
  }
  file.append(
    "turn/end",
    { turnId: open.turnId, status: "failed", reason: "error" },
    { eventId: `${open.turnId}:end` }
  );
}

async function chat(req: IncomingMessage, res: ServerResponse): Promise<void> {
  refreshCredential();
  const unavailable = modelUnavailable();
  if (unavailable !== undefined) throw new HttpError(503, unavailable);

  const body = await readJson(req);
  const target = sessionOf(body?.session);

  const text = typeof body?.text === "string" ? body.text.trim() : "";
  const ids = Array.isArray(body?.images) ? body.images.filter((id): id is string => typeof id === "string") : [];
  if (text === "" && ids.length === 0) throw new HttpError(400, "text_required");
  // The browser cites only ids; the bytes and metadata come from the store.
  for (const id of ids) {
    if (!attachments.has(id)) throw new HttpError(400, "unknown_attachment");
  }

  // Reserve synchronously: every await below must not open a second window for
  // another request to pass the same check and start a second run.
  if (turns.has(target.id)) throw new HttpError(409, "session_busy");
  const turnId = `turn-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const controller = new AbortController();
  turns.set(target.id, { controller, turnId, startedAt: Date.now() });

  let images: ImageRef[];
  try {
    images = await Promise.all(ids.map((id) => attachments.describe(id)));
  } catch (error) {
    const held = turns.get(target.id);
    if (held?.controller === controller) turns.delete(target.id);
    throw new HttpError(400, error instanceof Error ? error.message : String(error));
  }

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no"
  });
  res.write("retry: 1500\n\n");
  // The run belongs to the host: a client that goes away only stops receiving.
  // Stopping is an explicit `POST /api/stop` for that session.
  const emit = (event: Record<string, unknown>): void => {
    if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  try {
    await runner.run(text, {
      session: target,
      cellRoot: CELL_ROOT,
      emit,
      signal: controller.signal,
      images,
      turnId,
      inbox: inboxOf(target),
      interruptedReason: () =>
        turns.get(target.id)?.restartRequested === true ? "restart" : "user"
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The turn's failure has to be visible outside the browser too.
    console.warn(`[cell] turn aborted: ${message}`);
    closeFailedTurn(target, message);
    emit({ type: "error", error: message });
  } finally {
    const held = turns.get(target.id);
    if (held?.controller === controller) turns.delete(target.id);
    if (!res.writableEnded) res.end();
  }
}

/**
 * A message typed while the turn is running.
 *
 * It is admitted, not run: the turn keeps its socket, the message waits for the
 * next model request, and the reader gets an acceptance rather than a stream.
 * Delivering when no turn is running is a client mistake — that is an ordinary
 * `POST /api/chat`.
 */
async function steer(req: IncomingMessage, res: ServerResponse): Promise<void> {
  refreshCredential();
  const unavailable = modelUnavailable();
  if (unavailable !== undefined) throw new HttpError(503, unavailable);

  const body = await readJson(req);
  const target = sessionOf(body?.session);
  const active = turns.get(target.id);
  if (active === undefined) throw new HttpError(409, "no_turn_is_running");

  const text = typeof body?.text === "string" ? body.text.trim() : "";
  const ids = Array.isArray(body?.images) ? body.images.filter((id): id is string => typeof id === "string") : [];
  if (text === "" && ids.length === 0) throw new HttpError(400, "text_required");
  for (const id of ids) {
    if (!attachments.has(id)) throw new HttpError(400, "unknown_attachment");
  }
  const images = await Promise.all(ids.map((id) => attachments.describe(id)));
  // The turn may have ended while attachments were being read. Do not accept a
  // sentence into an inbox that no running turn will ever drain.
  const still = turns.get(target.id);
  if (still === undefined || still.controller !== active.controller) {
    throw new HttpError(409, "no_turn_is_running");
  }

  const delivered = inboxOf(target).deliver(target, { text, images, turnId: active.turnId });
  send(res, 202, { steered: true, session: target.id, turnId: active.turnId, seq: delivered.seq });
}

/**
 * Which active turns a forced restart must continue. With an explicit
 * session/turn the turn has to be running; without one, the intent covers
 * every turn the restart will interrupt. A plain restart needs no scope.
 */
function restartScope(body: Record<string, unknown> | undefined, resume: RestartResume): RestartTurnRef[] {
  if (resume !== "force") return [];
  const requestedSession = typeof body?.session === "string" ? body.session : "";
  const requestedTurn = typeof body?.turnId === "string" ? body.turnId : "";
  if (requestedSession === "" && requestedTurn === "") {
    return [...turns.entries()].map(([session, turn]) => ({ session, turnId: turn.turnId }));
  }
  const found = [...turns.entries()].find(
    ([session, turn]) =>
      (requestedSession === "" || session === requestedSession) &&
      (requestedTurn === "" || turn.turnId === requestedTurn)
  );
  if (found === undefined) throw new HttpError(409, "turn_not_running");
  return [{ session: found[0], turnId: found[1].turnId }];
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const denied = checkRequest(req);
  if (denied !== undefined) throw new HttpError(denied.status, denied.error);
  const url = new URL(req.url ?? "/", "http://127.0.0.1");

  if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/api/health")) {
    refreshCredential();
    const ready = modelReady();
    send(res, 200, {
      ok: true,
      id: cellId,
      cell: manifest.name,
      planner: ready ? "ai" : "none",
      model: ready ? profile.model : undefined,
      ...(profileError === undefined
        ? { provider: profile.provider, baseURL: profile.baseURL }
        : {}),
      modelSource,
      key: credential.status,
      keyName: credential.name,
      ...(profileError === undefined ? {} : { error: profileError }),
      tools: [...CELL_TOOL_NAMES],
      revision,
      bootId,
      // The current session's truth, for the single-transcript page; the full
      // set is a fact too, so a multi-session client does not have to guess.
      running: turns.has(session.id),
      runningSessions: [...turns.keys()],
      turns: [...turns.entries()].map(([sessionId, turn]) => ({
        sessionId,
        turnId: turn.turnId,
        startedAt: new Date(turn.startedAt).toISOString()
      }))
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/contract") {
    refreshCredential();
    send(
      res,
      200,
      buildContract({
        id: cellId,
        name: manifest.name,
        ...(modelReady() ? { model: profile.model } : {}),
        tools: [...CELL_TOOL_NAMES]
      })
    );
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/catalog") {
    const catalog = readCatalog(configHomePath);
    const settingsRead = readSettings(configHomePath);
    const errors = [...catalog.errors, ...(settingsRead.error === undefined ? [] : [settingsRead.error])];
    send(res, 200, {
      providers: catalog.providers.map((provider) => {
        const key = resolveCredential(
          { baseURL: provider.baseURL, apiKeyEnv: provider.apiKeyEnv },
          configHomePath
        );
        return {
          id: provider.id,
          ...(provider.name === undefined ? {} : { name: provider.name }),
          baseURL: provider.baseURL,
          apiKeyEnv: provider.apiKeyEnv,
          key: {
            status: key.status,
            source: key.source,
            ...(key.name === undefined ? {} : { name: key.name })
          },
          models: provider.models
        };
      }),
      ...(settingsRead.settings === undefined
        ? {}
        : {
            default: {
              provider: settingsRead.settings.defaultProvider,
              model: settingsRead.settings.defaultModel,
              ...(settingsRead.settings.defaultThinkingLevel === undefined
                ? {}
                : { thinkingLevel: settingsRead.settings.defaultThinkingLevel })
            }
          }),
      ...(errors.length === 0 ? {} : { error: errors.join("；") })
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/config") {
    refreshCredential();
    send(res, 200, {
      id: cellId,
      name: manifest.name,
      profile,
      modelSource,
      key: {
        status: credential.status,
        source: credential.source,
        ...(credential.name === undefined ? {} : { name: credential.name }),
        ...(credential.message === undefined ? {} : { message: credential.message })
      },
      ...(machine.settings === undefined
        ? {}
        : {
            defaults: {
              provider: machine.settings.defaultProvider,
              model: machine.settings.defaultModel,
              ...(machine.settings.defaultThinkingLevel === undefined
                ? {}
                : { thinkingLevel: machine.settings.defaultThinkingLevel })
            }
          }),
      ...(profileError === undefined ? {} : { error: profileError }),
      port: localConfig.port,
      actualPort,
      // Declared, not discovered: the provider never reports capacity.
      contextWindow: profile.contextWindow,
      revision
    });
    return;
  }

  if (req.method === "PUT" && url.pathname === "/api/port") {
    const body = await readJson(req);
    const parsed = parsePort(body?.port);
    if (!parsed.ok) throw new HttpError(400, parsed.errors.join("；"));
    // The port we already hold is taken by us; anything else has to be free.
    if (parsed.port !== actualPort && !(await portIsFree(parsed.port))) {
      throw new HttpError(409, `端口 ${parsed.port} 已被占用`);
    }
    try {
      writeConfigPort(localConfigPath, parsed.port);
    } catch (error) {
      throw new HttpError(500, `无法写入 config.json：${error instanceof Error ? error.message : String(error)}`);
    }
    localConfig = readConfig(localConfigPath);
    send(res, 200, { port: parsed.port });
    return;
  }

  if (req.method === "PUT" && url.pathname === "/api/model") {
    const body = await readJson(req);
    const parsed = parseModelProfile(body?.profile);
    if (!parsed.ok) throw new HttpError(400, parsed.errors.join("；"));
    if (credentialName(parsed.profile) === undefined) {
      throw new HttpError(400, "非官方端点必须提供 apiKeyEnv（密钥变量名）");
    }
    try {
      writeConfigModel(localConfigPath, parsed.profile);
    } catch (error) {
      throw new HttpError(500, `无法写入 config.json：${error instanceof Error ? error.message : String(error)}`);
    }
    refreshModel();
    send(res, 200, {
      profile,
      modelSource,
      key: { status: credential.status, source: credential.source, name: credential.name },
      ...(profileError === undefined ? {} : { error: profileError })
    });
    return;
  }

  if (req.method === "DELETE" && url.pathname === "/api/model") {
    try {
      clearConfigModel(localConfigPath);
    } catch (error) {
      throw new HttpError(500, `无法写入 config.json：${error instanceof Error ? error.message : String(error)}`);
    }
    refreshModel();
    send(res, 200, {
      profile,
      modelSource,
      key: { status: credential.status, source: credential.source, name: credential.name },
      ...(profileError === undefined ? {} : { error: profileError })
    });
    return;
  }

  if (req.method === "PUT" && url.pathname === "/api/defaults") {
    const body = await readJson(req);
    const catalog = readCatalog(configHomePath);
    const level = body?.thinkingLevel as ThinkingLevel | undefined;
    const checked = checkSelection(catalog, {
      provider: body?.provider,
      model: body?.model,
      ...(level === undefined ? {} : { thinkingLevel: level })
    });
    if (!checked.ok) throw new HttpError(400, checked.errors.join("；"));
    try {
      writeMachineSettings(configHomePath, {
        provider: checked.provider.id,
        model: checked.model.id,
        ...(level === undefined ? {} : { thinkingLevel: level })
      });
    } catch (error) {
      throw new HttpError(500, `无法写入 settings.json：${error instanceof Error ? error.message : String(error)}`);
    }
    refreshModel();
    send(res, 200, {
      defaults: {
        provider: checked.provider.id,
        model: checked.model.id,
        ...(level === undefined ? {} : { thinkingLevel: level })
      },
      profile,
      modelSource,
      key: { status: credential.status, source: credential.source, name: credential.name },
      ...(profileError === undefined ? {} : { error: profileError })
    });
    return;
  }

  if (req.method === "GET" && url.pathname.startsWith("/api/attachment/")) {
    let id: string;
    try {
      id = decodeURIComponent(url.pathname.slice("/api/attachment/".length));
    } catch {
      throw new HttpError(400, "bad_attachment_id");
    }
    if (!attachments.has(id)) throw new HttpError(404, "not_found");
    await streamFile(res, attachments.pathOf(id), {
      "content-type": attachments.mediaTypeOf(id),
      // Content-addressed: the bytes behind one id never change.
      "cache-control": "public, max-age=31536000, immutable"
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/attach") {
    const data = await readBinary(req, 64 * 1024 * 1024);
    if (data.length === 0) throw new HttpError(400, "empty_image");
    try {
      const image = await attachments.admit({ data, name: url.searchParams.get("name") ?? undefined });
      send(res, 200, { image });
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/raw") {
    // A picture the transcript points at. The page is the same user's, so the
    // boundary is the cell folder, not a content type.
    const requested = url.searchParams.get("path") ?? "";
    if (requested === "") throw new HttpError(400, "path_required");
    const target = resolve(CELL_ROOT, requested);
    if (target !== CELL_ROOT && !target.startsWith(CELL_ROOT + sep)) {
      throw new HttpError(403, "outside_cell");
    }
    if (!existsSync(target) || !statSync(target).isFile()) throw new HttpError(404, "not_found");
    const realRoot = realpathSync(CELL_ROOT);
    let realTarget: string;
    try {
      realTarget = realpathSync(target);
    } catch {
      throw new HttpError(404, "not_found");
    }
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
      throw new HttpError(403, "outside_cell");
    }
    await streamFile(res, realTarget, {
      "content-type": MIME[extname(realTarget).toLowerCase()] ?? "application/octet-stream",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff"
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/history") {
    const target = sessionOf(url.searchParams.get("session"));
    send(res, 200, {
      cell: manifest.name,
      session: target.id,
      messages: historyItems(target.records()),
      // Explicit facts instead of a silent subset: the full log is returned,
      // so there is no hidden truncation to discover later.
      hasMore: false,
      nextCursor: null
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/sessions") {
    send(res, 200, {
      current: session.id,
      sessions: listSessions(dataDir).map((summary) => ({ ...summary, running: turns.has(summary.id) }))
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/sessions") {
    const body = await readJson(req);
    const title = typeof body?.title === "string" ? body.title.trim() : "";
    session = register(createSession(dataDir, manifest.name));
    if (title !== "") session.append("session/title", { title });
    send(res, 201, { current: session.id });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/sessions/rename") {
    const body = await readJson(req);
    // Titles live in the record stream, so renaming is an append: the newest
    // title wins and the log stays append-only. An empty title is refused here
    // rather than written, because the list falls back to the id for `undefined`.
    const id = typeof body?.id === "string" ? body.id : "";
    if (id === "") throw new HttpError(400, "id_required");
    const title = typeof body?.title === "string" ? body.title.trim() : "";
    if (title === "") throw new HttpError(400, "title_required");
    const target = sessionOf(id);
    if (title !== target.title()) target.append("session/title", { title });
    send(res, 200, { ok: true, id: target.id, title });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/sessions/delete") {
    const body = await readJson(req);
    const id = typeof body?.id === "string" ? body.id : "";
    if (id === "") throw new HttpError(400, "id_required");
    if (turns.has(id)) throw new HttpError(409, "session_busy");
    try {
      deleteSession(dataDir, id);
      sessions.delete(id);
      send(res, 200, { ok: true });
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/sessions/resume") {
    refreshCredential();
    if (!modelReady()) throw new HttpError(503, modelUnavailable() ?? "model_unavailable");
    const body = await readJson(req);
    const target = sessionOf(body?.session);
    if (turns.has(target.id)) throw new HttpError(409, "session_busy");
    const turn = lastTurn(target.records());
    if (turn === undefined || !isResumable(turn)) throw new HttpError(409, "nothing_to_resume");
    // The run outlives this request, exactly like a chat turn: the reply only
    // says the continuation started. A reader's resume never spends a budget.
    void resumeTurn(target, turn, "manual");
    send(res, 200, { ok: true, session: target.id, turnId: turn.turnId });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/sessions/select") {
    const body = await readJson(req);
    const id = typeof body?.id === "string" ? body.id : "";
    if (id === "") throw new HttpError(400, "id_required");
    try {
      // Open/reuse through the single-writer registry, then move the pointer.
      const target = sessionOf(id);
      setCurrentSession(dataDir, target.id);
      session = target;
      send(res, 200, { current: session.id });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error instanceof SessionFormatMismatch) throw new HttpError(409, error.message);
      throw new HttpError(404, error instanceof Error ? error.message : String(error));
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/jobs") {
    send(res, 200, {
      foregroundSeconds: SHELL_FOREGROUND_SECONDS,
      jobs: jobs.list().map(jobView)
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/jobs/output") {
    const id = url.searchParams.get("id") ?? "";
    if (id === "") throw new HttpError(400, "id_required");
    const raw = url.searchParams.get("offset");
    const offset = raw === null ? undefined : Number(raw);
    if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) {
      throw new HttpError(400, "invalid_offset");
    }
    try {
      send(res, 200, jobs.output(id, offset));
    } catch {
      throw new HttpError(404, "job_not_found");
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/jobs/stop") {
    const body = await readJson(req);
    const id = typeof body?.id === "string" ? body.id : "";
    if (id === "") throw new HttpError(400, "id_required");
    try {
      send(res, 200, jobs.stop(id));
    } catch {
      throw new HttpError(404, "job_not_found");
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/jobs/clear") {
    send(res, 200, { cleared: jobs.clearFinished() });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/chat") {
    await chat(req, res);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/steer") {
    await steer(req, res);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/stop") {
    const body = await readJson(req);
    const target = sessionOf(body?.session);
    const active = turns.get(target.id);
    if (active === undefined) throw new HttpError(409, "no_turn_is_running");
    active.controller.abort();
    send(res, 200, { ok: true, session: target.id, turnId: active.turnId });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/apply") {
    // Builds are serialized inside applyBuild; a running turn keeps using the
    // old artifact, exactly like the page does.
    const result = await applyBuild();
    send(res, result.ok ? 200 : 500, result);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/restart") {
    // Leaving with RESTART_EXIT is a request the launcher honours: it rebuilds
    // and starts the cell again, so the page comes back on its own. Started any
    // other way, exit 75 is just an exit. The marker is how the next boot tells
    // a requested restart from a crash; do not abort the turns here, or their
    // `turn/end` would say "user" and auto-resume would skip them.
    const body = await readJson(req);
    const requested = body?.resume;
    if (requested !== undefined && requested !== "auto" && requested !== "force") {
      throw new HttpError(400, "invalid_resume");
    }
    const resume: RestartResume = requested === "force" ? "force" : "auto";
    // Validate the named turn before doing anything irreversible.
    const turnsToContinue = restartScope(body, resume);
    // Write the evidence first: a shutdown that hangs must not turn a requested
    // restart into a crash.
    let durable = true;
    try {
      writeRestartIntent(CELL_ROOT, {
        requestedAt: new Date().toISOString(),
        resume,
        turns: turnsToContinue
      });
    } catch (error) {
      durable = false;
      console.warn(`[cell] could not write restart marker: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Background processes and builds belong to this generation; a restart ends them.
    abortBuilds();
    await jobs.shutdown();
    // A failed marker write leaves the next boot no evidence of `force`; the
    // response must say so instead of promising a continuation that will not
    // happen.
    const effective: RestartResume = durable ? resume : "auto";
    send(res, 200, {
      ok: true,
      note:
        effective === "force"
          ? "restarting; the launcher rebuilds and the named turns continue"
          : "restarting; the launcher rebuilds and comes back",
      resume: effective,
      durable,
      turns: effective === "force" ? turnsToContinue : []
    });
    setTimeout(() => process.exit(RESTART_EXIT), 50);
    return;
  }

  if (url.pathname.startsWith("/api/")) throw new HttpError(404, "not_found");
  if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "method_not_allowed");

  await serveFile(staticFile(shellRoot, url.pathname), res);
}

const server: Server = createServer((req, res) => {
  route(req, res).catch((error: unknown) => {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof Error ? error.message : String(error);
    if (status >= 500) console.error(`[cell] ${req.method} ${req.url}: ${message}`);
    if (!res.headersSent) send(res, status, { error: message });
    else if (!res.writableEnded) res.end();
  });
});

function onListening(): void {
  const address = server.address();
  const actual = typeof address === "object" && address !== null ? address.port : port;
  actualPort = actual;
  // First start: the manifest has no port yet, so keep the one the OS gave us.
  // From here on this cell comes back on the same port unless the settings page
  // says otherwise. The launcher may instead pass an explicit PORT.
  if (typeof localConfig.port !== "number") {
    try {
      writeConfigPort(localConfigPath, actual);
      localConfig = readConfig(localConfigPath);
      console.log(`[cell] pinned port ${actual} in config.json`);
    } catch (error) {
      console.warn(`[cell] could not pin the port: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // The launcher reports `starting`; the running cell reports its real address.
  // A host started by hand (or by `pnpm dev`) has no launcher owning that file,
  // so it stays out of it: writing there would replace the address the launcher
  // is about to check, and a killed test instance could block the next start.
  if (process.env.SOFTLET_LAUNCHER === "1") {
    const runFile = join(CELL_ROOT, ".softlet", "run.json");
    let previous: Record<string, unknown> = {};
    try {
      previous = JSON.parse(readFileSync(runFile, "utf8")) as Record<string, unknown>;
    } catch {
      previous = {};
    }
    mkdirSync(join(CELL_ROOT, ".softlet"), { recursive: true });
    // Carrying a previous generation's exit fields into a live one makes the file
    // say both "listening" and "exited"; the terminal facts belong to a run that
    // has ended, so a new run drops them.
    const state: Record<string, unknown> = {
      ...previous,
      state: "listening",
      pid: process.pid,
      port: actual,
      startedAt: new Date().toISOString()
    };
    delete state.endedAt;
    delete state.exitCode;
    delete state.signal;
    delete state.error;
    writeFileSync(runFile, `${JSON.stringify(state, null, 2)}\n`);
  }
  console.log(`cell ${manifest.name} on http://127.0.0.1:${actual}`);
  const modelProblem = modelUnavailable();
  if (modelProblem !== undefined) console.warn(`model: ${modelProblem}; chat is disabled`);
  else console.log(`model: ${profile.provider}/${profile.model} (${modelSource})`);
}

/**
 * Recover before listening. The old delay let a page start a new turn first;
 * the scan then saw that live turn as the leftover and closed it.
 */
async function start(): Promise<void> {
  try {
    await reclaimInterruptedTurns();
  } catch (error) {
    console.warn(`[cell] resume scan failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  server.listen(port, "127.0.0.1", onListening);
}

void start();

function shutdown(): void {
  // Stop the processes and builds this generation owns before the server goes away;
  // the deadline keeps a stubborn child from blocking the exit.
  abortBuilds();
  void jobs.shutdown().finally(() => server.close(() => process.exit(0)));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
