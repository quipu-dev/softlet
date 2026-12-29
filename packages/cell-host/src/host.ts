/**
 * One replaceable host generation: routes, conversation, tools and config.
 *
 * The boot layer (`main.ts`) owns the listener and the shared state; every
 * request is dispatched to the generation that is current. `apply` imports a
 * fresh copy of this module graph from an artifact snapshot and swaps it in,
 * so changes to routes, tools, the runner, the kernel and the UI artifact all
 * take effect without restarting the process.
 */
import { randomUUID } from "node:crypto";
import { type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer } from "node:net";
import { pipeline } from "node:stream/promises";
import { gzipSync } from "node:zlib";
import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SESSION_FORMATS,
  SessionFormatMismatch,
  SessionVocabularyError,
  appendRecord,
  createSession,
  currentSession,
  deleteSession,
  inspectSession,
  isKnownFormat,
  listSessions,
  openSession,
  sessionVocabulary,
  setCurrentSession,
  type LiveSession
} from "@softlet/session";
import { parseModelProfile, type ImageRef } from "@softlet/planner";
import { historyDelta } from "./history.js";
import { JobService, type JobSummary } from "./jobs.js";
import { parsePort, readManifest, type CellManifest } from "./models.js";
import {
  DEFAULT_MAX_FAILURES,
  clearConfigModel,
  configPath,
  parseMaxFailures,
  readConfig,
  resolveCellProfile,
  resolveMaxFailures,
  writeConfigMaxFailures,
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
  danglingCalls,
  INTERRUPTED_RESULT,
  isOpen,
  isResumable,
  lastTurn,
  MAX_AUTO_RESUME,
  resumeCount,
  resumeLimit,
  type ResumeMode,
  type ResumeReason,
  type TurnState
} from "./turn.js";
import { trailingDraft } from "./conversation.js";
import { SessionInbox } from "./inbox.js";
import { buildContract } from "./contract.js";
import { SHELL_FOREGROUND_SECONDS } from "./tools.js";
import { assemble, discoverWiring, matchRoute, type Wiring, type WiringContext } from "./wiring.js";
import { createAttachmentStore } from "./attachments.js";
import { checkRequest } from "./request-guard.js";
import {
  GENERATION_PROTOCOL,
  restartSuggested,
  type ActiveTurn,
  type ApplyResult,
  type BootApi,
  type HotHost,
  type SessionFollower,
  type SharedState
} from "./state.js";

/**
 * Build one serving generation. `wiring` is a test seam: the running host
 * discovers its wiring from the `wiring/` directory beside this module.
 */
export async function createHost(shared: SharedState, boot: BootApi, wiring?: Wiring): Promise<HotHost> {
// The launcher exports this; `pnpm dev` runs from the cell root, which is the
// same thing.
const CELL_ROOT = process.env.SOFTLET_CELL_ROOT ?? process.cwd();
if (shared.protocol !== undefined && shared.protocol !== GENERATION_PROTOCOL) {
  throw new Error(`generation protocol ${String(shared.protocol)} is not ${GENERATION_PROTOCOL}; restart the process`);
}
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
// Artifact layout: `<cell>/dist/cell-host/shell`, copied into every generation
// snapshot at `.softlet/generations/<n>/cell-host/shell`. The shell is served
// from the snapshot beside this module, never from the live `dist/` that a
// concurrent build replaces: a page, its chunks and the routes that answer it
// always come from the same generation. A source checkout has no shell until
// it is built; `pnpm dev:shell` serves it from Vite instead.
function pickShellRoot(): string {
  if (process.env.SOFTLET_SHELL_ROOT !== undefined) return process.env.SOFTLET_SHELL_ROOT;
  const beside = join(dirname(fileURLToPath(import.meta.url)), "shell");
  if (existsSync(join(beside, "index.html"))) return beside;
  return join(CELL_ROOT, "dist", "cell-host", "shell");
}
const shellRoot = pickShellRoot();
const dataDir = process.env.SOFTLET_HOME ?? join(CELL_ROOT, manifest.data ?? "data");
/** Pictures the model has seen live here, immutably; `data/` is the cell's memory. */
const attachments = (shared.attachments ?? createAttachmentStore(dataDir)) as ReturnType<typeof createAttachmentStore>;
/** Processes outlive turns and belong to the host, not to one run. */
const jobs = (shared.jobs ?? new JobService({
  root: CELL_ROOT,
  onSettled: (job) => shared.jobSettled?.(job)
})) as JobService;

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
  let target: LiveSession;
  try {
    target = sessionOf(job.sessionId);
  } catch {
    return;
  }
  const active = turns.get(job.sessionId);
  try {
    inboxOf(target).deliverEvent(target, {
      block: "job",
      text: jobEvent(job),
      ...(active === undefined ? {} : { turnId: active.turnId })
    });
  } catch (error) {
    // A session whose format does not allow `message/context` (a corrupted or
    // mixed log) still gets the notice in the run log; the append is refused.
    console.warn(
      `[cell] job ${job.id}: could not notify session ${target.id}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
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
/**
 * One in-memory `SessionFile` per session. Opening a second instance of the
 * same file would give two record caches two different views of the log; the
 * registry is the single writer and lives across generations on `shared`.
 */
const sessions = shared.sessions;
function register(file: LiveSession): LiveSession {
  sessions.set(file.id, file);
  return file;
}
if (shared.session === undefined) shared.session = register(currentSession(dataDir, manifest.name));
let session: LiveSession = shared.session;
// A boot is where someone notices weeks-old memory: say which files this build
// cannot read, and say that they were left alone. No action is offered here.
for (const summary of listSessions(dataDir)) {
  if (summary.state === "ok") continue;
  if (summary.state === "invalid-records") {
    const types = (summary.unknownTypes ?? []).join(", ");
    console.warn(
      `session ${summary.id}: format "${summary.format ?? "unknown"}" does not allow record type(s) ${types}; readable, not writable`
    );
    continue;
  }
  const why =
    summary.state === "unreadable-format"
      ? `format "${summary.format ?? "unknown"}" is not one of this build's formats`
      : "header unreadable";
  console.warn(`session ${summary.id}: ${why}; not opened, not modified`);
}

/**
 * Record types in a live session's log that its own format does not allow.
 *
 * Read through `header` and `records()`, never through a method this generation
 * added: a live `SessionFile` was created by a predecessor generation and keeps
 * that generation's class (docs/hot-reload.md), so the check has to work on the
 * shape every generation has. Judging the same log the same way across a swap
 * is the point.
 */
function sessionViolations(file: LiveSession): Array<{ seq: number; type: string }> {
  const format = file.header?.format;
  const vocabulary = typeof format === "string" ? sessionVocabulary(format) : undefined;
  if (vocabulary === undefined) return [];
  return file
    .records()
    .filter((record) => !vocabulary.has(record.type))
    .map((record) => ({ seq: record.seq, type: record.type }));
}

/**
 * A session whose log already holds a record type its format does not allow is
 * readable and exportable, never writable: that format's readers project its
 * vocabulary, so another append would make the log a mixture neither format's
 * reader can read whole.
 */
function assertWritable(file: LiveSession): void {
  file.refresh();
  const violations = sessionViolations(file);
  if (violations.length === 0) return;
  const types = [...new Set(violations.map((entry) => entry.type))];
  throw new HttpError(
    409,
    `session ${file.id}: format "${file.header.format}" does not allow record type(s) ${types
      .map((type) => `"${type}"`)
      .join(", ")} already in the log; readable, not writable`
  );
}

/** The session a request names, or the current one when it names none. */
function sessionOf(id: unknown): LiveSession {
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

// What this generation exposes: discovered from the wiring directory beside
// this module, or the wiring a test handed in. A wiring that will not mount
// (bad shape, duplicate name, shadowing route) throws here, and the boot layer
// refuses the swap — the previous generation keeps serving.
const wiringContext: WiringContext = {
  cellRoot: CELL_ROOT,
  dataDir,
  configHome: configHomePath,
  jobs,
  attachments,
  apply: (handoff) => applyAndHandoff(handoff),
  baseUrl: () => `http://127.0.0.1:${boot.actualPort()}/`,
  log: (message) => console.warn(`[cell] ${message}`)
};
const assembly = wiring === undefined ? await discoverWiring(wiringContext) : assemble([wiring]);
/** The tool names this generation offers; the only list the host knows. */
const toolNames = assembly.tools.map((tool) => tool.name);
/**
 * One active turn per session. Different sessions run at the same time; the
 * same session never does. This is a correctness boundary, not a concurrency
 * limit: turns survive hot replacement because the map lives on `shared`.
 */
const turns = shared.turns;
/**
 * Pages following a session's turn. The map lives on `shared` so a turn that
 * was handed to a newer generation still reaches the pages that attached to an
 * older one; each follower is a closure over its own response.
 */
const followers = (shared.followers ??= new Map()) as Map<string, Set<SessionFollower>>;

/** Send one event to every page attached to this session. */
function broadcast(sessionId: string, event: Record<string, unknown>): void {
  const held = followers.get(sessionId);
  if (held === undefined) return;
  for (const follower of [...held]) follower.send(event);
}

/** The turn is over: let go of every attached stream. */
function endFollowers(sessionId: string): void {
  const held = followers.get(sessionId);
  if (held === undefined) return;
  followers.delete(sessionId);
  for (const follower of [...held]) follower.close();
}

/**
 * One inbox per session, created on demand and kept across turns: a message the
 * reader typed mid-turn outlives the turn it was typed in.
 */
const inboxes = shared.inboxes as Map<string, SessionInbox>;

function inboxOf(target: LiveSession): SessionInbox {
  const held = inboxes.get(target.id);
  if (held !== undefined) return held;
  const created = new SessionInbox();
  inboxes.set(target.id, created);
  return created;
}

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

/**
 * Rebuild and hot-swap, then record which turn (if any) asked for the handoff.
 *
 * Only the turn that called the tool is handed over: it stops at the tool
 * boundary and whichever generation is serving resumes it. Other sessions'
 * turns, and turns running while a page applies, keep running in their old
 * generation, which stays alive until they finish. A build whose artifacts did
 * not change swaps nothing and interrupts nothing.
 *
 * The pending ref is read by the serving generation's handoff watcher, so it
 * is adopted by whatever generation is current once the old turn has left —
 * even if another apply happens first.
 */
async function applyAndHandoff(handoffTurn?: { session: string; turnId: string }): Promise<ApplyResult> {
  const from = shared.generation;
  const before = new Set<string>(toolNames);
  const result = await boot.apply();
  if (!result.ok) return result;
  const next = shared.toolNames ?? [...toolNames];
  const after = new Set(next);
  const addedTools = next.filter((name) => !before.has(name));
  const removedTools = [...before].filter((name) => !after.has(name));
  const handed =
    result.reloaded === true && handoffTurn !== undefined && handoffTurn.turnId !== "" ? handoffTurn : undefined;
  if (handed !== undefined) {
    // Tell the old runner why its abort happens: the turn is being handed
    // over, not stopped by the reader, so it closes as `interrupted/reload`.
    const active = turns.get(handed.session);
    if (active !== undefined && active.turnId === handed.turnId) active.handoff = true;
    const pending = (shared.pendingHandoffs ??= []);
    pending.push({ session: handed.session, turnId: handed.turnId, from, at: Date.now() });
    shared.wakeHandoffs?.();
  }
  return {
    ...result,
    tools: next,
    ...(addedTools.length === 0 ? {} : { addedTools }),
    ...(removedTools.length === 0 ? {} : { removedTools }),
    ...(handed === undefined ? {} : { handoff: handed })
  };
}

function createRunner(): CellRunner {
  const maxFailures = resolveMaxFailures(localConfig);
  return new CellRunner({
    name: manifest.name,
    apiKey,
    profile,
    tools: assembly.tools,
    attachments,
    ...(maxFailures === undefined ? {} : { maxFailures })
  });
}

let runner = createRunner();

function rebuildRunner(): void {
  runner = createRunner();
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
  // the model should know it is not simply being retried again.
  if (mode === "manual" && turn.autoResumes >= MAX_AUTO_RESUME) return "limit";
  if (turn.end?.reason === "restart") return "restart";
  if (turn.end?.reason === "crash") return "crash";
  if (turn.end?.reason === "reload") return "reload";
  if (turn.interrupted === "restart") return "restart";
  if (turn.interrupted === "crash") return "crash";
  if (turn.interrupted === "reload") return "reload";
  return "unknown";
}

/**
 * What the log should say when this session's active turn is aborted. A handoff
 * continues the same turn in the next generation; a user restart closes it for
 * good (manual continuation only); anything else is the reader stopping it.
 */
function abortReasonOf(sessionId: string): "reload" | "restart" | "user" {
  const active = turns.get(sessionId);
  if (active?.handoff === true) return "reload";
  if (active?.restart === true) return "restart";
  return "user";
}

/**
 * Continue an interrupted turn, without a reader attached. Events are still
 * recorded in the session, so a page that polls `/api/history` sees the run.
 *
 * Every open turn gets its own task; one failure must not stop the others.
 */
async function resumeTurn(file: LiveSession, turn: TurnState, mode: ResumeMode): Promise<void> {
  refreshCredential();
  if (turns.has(file.id) || !modelReady()) return;
  file.refresh();
  const violations = sessionViolations(file);
  if (violations.length > 0) {
    const types = [...new Set(violations.map((entry) => entry.type))];
    console.warn(
      `[cell] session ${file.id}: format "${file.header.format}" does not allow record type(s) ${types.join(", ")}; not resuming ${turn.turnId}`
    );
    return;
  }
  const controller = new AbortController();
  turns.set(file.id, {
    controller,
    turnId: turn.turnId,
    startedAt: Date.now(),
    generation: shared.generation
  });
  const reason = interruptionReason(turn, mode);
  const counted = mode !== "manual";
  const modeAttempt = counted ? resumeCount(turn, mode) + 1 : undefined;
  let limit = counted ? resumeLimit(mode) : undefined;
  const budget: "auto" | "force" | undefined = reason === "limit" ? "auto" : undefined;
  if (reason === "limit") limit = resumeLimit("auto");
  try {
    await runner.run(turn.text, {
      session: file,
      cellRoot: CELL_ROOT,
      emit: (event) => broadcast(file.id, event),
      signal: controller.signal,
      turnId: turn.turnId,
      inbox: inboxOf(file),
      interruptedReason: () => abortReasonOf(file.id),
      abortForHandoff: () => controller.abort(),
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
    appendRecord(file, "message/notice", { text: `续跑中止：${message}` }, { eventId: `${turn.turnId}:resume-error` });
    // `run` normally closes the turn; an error before it did leaves it open,
    // which would make the next boot resume it again. Close it here.
    const after = lastTurn(file.records());
    if (after !== undefined && isOpen(after)) {
      appendRecord(file,
        "turn/end",
        { turnId: after.turnId, status: "failed", reason: "error" },
        { eventId: `${after.turnId}:end` }
      );
    }
  } finally {
    turns.delete(file.id);
    endFollowers(file.id);
    boot.markIdle?.();
  }
}

/**
 * A turn the process did not finish is an interrupt, not a silence: close it
 * with a reason so the log says what happened, then continue every open turn
 * that was cut off by the host rather than stopped by the reader.
 *
 * Hot replacement never runs this: turns survive a generation swap in memory.
 * Only a first boot after a crash or a user restart calls it. A turn the user
 * restart closed already says `reason:"restart"`, so it is left resumable by
 * hand and never continued automatically. All tasks start together — no queue,
 * no global cap.
 */
async function reclaimInterruptedTurns(): Promise<void> {
  const reason = "crash" as const;

  for (const summary of listSessions(dataDir)) {
    let file: LiveSession;
    try {
      file = sessions.get(summary.id) ?? register(openSession(dataDir, summary.id));
    } catch (error) {
      console.warn(`[cell] cannot open session ${summary.id}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    // A generation that was still leaving may have appended after this one
    // cached the file; recovery has to judge the log on disk, not the cache.
    file.refresh();
    // A known format whose log holds a type outside its vocabulary is reported
    // and left alone: no tool result, no turn closing, no automatic resume.
    const violations = sessionViolations(file);
    if (violations.length > 0) {
      const types = [...new Set(violations.map((entry) => entry.type))];
      console.warn(
        `[cell] session ${summary.id}: format "${file.header.format}" does not allow record type(s) ${types.join(", ")}; not resumed, not modified`
      );
      continue;
    }

    let turn = lastTurn(file.records());
    if (turn === undefined) continue;
    if (isOpen(turn)) {
      // The process died mid-batch: those calls will never report back, so the
      // log gets their ending here — otherwise the page shows them running forever.
      for (const call of danglingCalls(file.records())) {
        appendRecord(file, "tool/result", {
          ...(call.toolCallId === undefined ? {} : { toolCallId: call.toolCallId }),
          name: call.name,
          ok: false,
          preview: INTERRUPTED_RESULT
        });
      }
      appendRecord(file, "turn/interrupt", { turnId: turn.turnId, reason }, { eventId: `${turn.turnId}:interrupt` });
      appendRecord(file,
        "turn/end",
        { turnId: turn.turnId, status: "interrupted", reason },
        { eventId: `${turn.turnId}:end` }
      );
      turn = lastTurn(file.records()) ?? turn;
    }
    if (!isResumable(turn)) continue;
    // A stop is the reader's brake and a user restart is an explicit handover
    // to the next process: both are resumable by hand, never on boot.
    if (turn.end?.reason === "user" || turn.end?.reason === "restart") continue;
    const mode: ResumeMode = "auto";
    if (turn.autoResumes >= MAX_AUTO_RESUME) {
      const eventId = `${turn.turnId}:resume-limit`;
      appendRecord(file,
        "turn/abandon",
        { turnId: turn.turnId, reason: "limit" },
        { eventId: `${turn.turnId}:abandon:${file.records().length}` }
      );
      appendRecord(file,
        "message/notice",
        { text: `自动续跑已停止：这个回合已经自动续跑 ${MAX_AUTO_RESUME} 次。可以手动继续。` },
        { eventId }
      );
      continue;
    }
    refreshCredential();
    if (!modelReady()) {
      appendRecord(file,
        "turn/abandon",
        { turnId: turn.turnId, reason: "model_unavailable" },
        { eventId: `${turn.turnId}:abandon:${file.records().length}` }
      );
      appendRecord(file,
        "message/notice",
        { text: `自动续跑跳过：${modelUnavailable() ?? "模型不可用"}` },
        { eventId: `${turn.turnId}:resume-no-key` }
      );
      continue;
    }
    console.log(
      `[cell] continuing interrupted turn ${turn.turnId} in ${summary.id} (auto ${resumeCount(turn, mode) + 1}/${resumeLimit(mode) ?? "∞"})`
    );
    void resumeTurn(file, turn, mode);
  }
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

/**
 * One JSON answer. Transcripts are text and grow with the session, so a body
 * worth compressing is compressed when the caller asked for it: over a remote
 * link that is the difference between one megabyte and a third of it. Streams
 * (`text/event-stream`) do not come through here and are never buffered.
 */
function send(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    vary: "accept-encoding"
  };
  const accept = res.req?.headers["accept-encoding"] ?? "";
  if (json.length >= 1024 && /\bgzip\b/.test(accept)) {
    const packed = gzipSync(json);
    res.writeHead(status, { ...headers, "content-encoding": "gzip", "content-length": String(packed.length) });
    res.end(packed);
    return;
  }
  res.writeHead(status, headers);
  res.end(json);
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

/** Vite's content-hashed chunks live under `assets/` and never change under a name. */
function cacheControlOf(file: string): string {
  return file.includes(`${sep}assets${sep}`) ? "public, max-age=31536000, immutable" : "no-store";
}

async function serveFile(file: string | undefined, res: ServerResponse): Promise<void> {
  if (file === undefined) {
    send(res, 404, { error: "not_found" });
    return;
  }
  await streamFile(res, file, {
    "content-type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
    "cache-control": cacheControlOf(file)
  });
}

/**
 * What the page needs to update itself: the entry chunk of this generation's
 * shell, its stylesheet, and the vendor chunk both it and the current page
 * import. A page that sees a different vendor file cannot hot-swap (two React
 * instances) and refreshes instead.
 */
function uiManifest(): { entry?: string; css: string[]; vendor?: string } {
  const path = join(shellRoot, ".vite", "manifest.json");
  const parsed = (() => {
    try {
      return JSON.parse(readFileSync(path, "utf8")) as Record<string, { file?: string; imports?: string[]; css?: string[]; isEntry?: boolean }>;
    } catch {
      return undefined;
    }
  })();
  if (parsed === undefined) return { css: [] };
  const entry = Object.entries(parsed).find(([, value]) => value.isEntry === true)?.[1];
  if (entry?.file === undefined) return { css: [] };
  const firstImport = entry.imports?.[0];
  const vendor = firstImport === undefined ? undefined : parsed[firstImport]?.file;
  return {
    entry: `/${entry.file}`,
    css: (entry.css ?? []).map((file) => `/${file}`),
    ...(vendor === undefined ? {} : { vendor: `/${vendor}` })
  };
}

/**
 * Server-sent updates: a page holding this stream learns that a new
 * generation is serving without polling `/health`. The stream is served by
 * the generation that opened it, which stays loaded after a swap, so it sees
 * `shared.revision` move and tells its own page to update.
 */
function eventStream(req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no"
  });
  res.write("retry: 1500\n\n");
  const emit = (event: Record<string, unknown>): void => {
    if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  let seen = shared.revision;
  let pinged = Date.now();
  emit({ type: "ready", revision: shared.revision, bootId: boot.bootId, generation: shared.generation });
  const timer = setInterval(() => {
    if (shared.revision !== seen) {
      seen = shared.revision;
      emit({ type: "update", revision: shared.revision, bootId: boot.bootId, generation: shared.generation });
      return;
    }
    if (Date.now() - pinged >= 15_000) {
      pinged = Date.now();
      if (!res.writableEnded && !res.destroyed) res.write(": keepalive\n\n");
    }
  }, 250);
  timer.unref?.();
  const stop = (): void => clearInterval(timer);
  req.on("close", stop);
  res.on("close", stop);
  res.on("error", stop);
}

/** A thrown run still leaves a closed turn: no later boot may resume it. */
function closeFailedTurn(file: LiveSession, message: string): void {
  appendRecord(file, "message/notice", { text: `这一轮中止：${message}` });
  const open = lastTurn(file.records());
  if (open === undefined || !isOpen(open)) return;
  for (const call of danglingCalls(file.records())) {
    appendRecord(file, "tool/result", {
      ...(call.toolCallId === undefined ? {} : { toolCallId: call.toolCallId }),
      name: call.name,
      ok: false,
      preview: INTERRUPTED_RESULT
    });
  }
  appendRecord(file,
    "turn/end",
    { turnId: open.turnId, status: "failed", reason: "error" },
    { eventId: `${open.turnId}:end` }
  );
}

/** How often the chat stream says "still here" while the model is thinking. */
const CHAT_KEEPALIVE_MS = 15_000;

async function chat(req: IncomingMessage, res: ServerResponse): Promise<void> {
  refreshCredential();
  const unavailable = modelUnavailable();
  if (unavailable !== undefined) throw new HttpError(503, unavailable);

  const body = await readJson(req);
  const target = sessionOf(body?.session);
  assertWritable(target);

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
  turns.set(target.id, {
    controller,
    turnId,
    startedAt: Date.now(),
    generation: shared.generation
  });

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
    // Every page following this session sees the same frames the sender does.
    broadcast(target.id, event);
    if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  // A dead client socket never reports itself, and the model may think for a
  // long time before the first token: a comment frame is what lets the page's
  // idle ceiling tell "still working" from "connection gone".
  const keepalive = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) res.write(": keepalive\n\n");
  }, CHAT_KEEPALIVE_MS);
  keepalive.unref?.();

  try {
    await runner.run(text, {
      session: target,
      cellRoot: CELL_ROOT,
      emit,
      signal: controller.signal,
      images,
      turnId,
      inbox: inboxOf(target),
      interruptedReason: () => abortReasonOf(target.id),
      abortForHandoff: () => controller.abort()
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The turn's failure has to be visible outside the browser too.
    console.warn(`[cell] turn aborted: ${message}`);
    closeFailedTurn(target, message);
    emit({ type: "error", error: message });
  } finally {
    clearInterval(keepalive);
    const held = turns.get(target.id);
    if (held?.controller === controller) turns.delete(target.id);
    endFollowers(target.id);
    if (!res.writableEnded) res.end();
    boot.markIdle?.();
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
  assertWritable(target);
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

/** The `after` cursor a caller passed; a value that is not a seq is refused. */
function afterOf(url: URL): number | undefined {
  const raw = url.searchParams.get("after");
  if (raw === null || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new HttpError(400, "invalid_after");
  return value;
}

/**
 * A page following a session's turn: one `sync` frame carrying the transcript
 * delta, then the same frames `POST /api/chat` streams. The stream ends when
 * the turn does; a page still following re-attaches, and the sync is
 * authoritative, so a gap between two attachments costs nothing but a re-read
 * of the open turn.
 */
function followSession(req: IncomingMessage, res: ServerResponse, target: LiveSession, after: number | undefined): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no"
  });
  res.write("retry: 1500\n\n");
  let open = true;
  const write = (event: Record<string, unknown>): void => {
    if (open && !res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  // Registered before the log is read: the snapshot is synchronous, so no
  // event can land between the two, and the queue keeps that true regardless.
  let queued: Array<Record<string, unknown>> | undefined = [];
  const follower: SessionFollower = {
    send: (event) => {
      if (queued !== undefined) queued.push(event);
      else write(event);
    },
    close: () => {
      open = false;
      if (!res.writableEnded) res.end();
    }
  };
  let held = followers.get(target.id);
  if (held === undefined) {
    held = new Set();
    followers.set(target.id, held);
  }
  const set = held;
  set.add(follower);
  const stop = (): void => {
    open = false;
    set.delete(follower);
    if (set.size === 0 && followers.get(target.id) === set) followers.delete(target.id);
  };
  req.on("close", stop);
  res.on("close", stop);
  res.on("error", stop);

  target.refresh();
  const running = turns.has(target.id);
  const delta = historyDelta(target.records(), after);
  write({
    type: "sync",
    cell: manifest.name,
    session: target.id,
    running,
    head: delta.head,
    prefix: delta.prefix,
    items: delta.items,
    cursor: delta.cursor
  });
  const pending = queued ?? [];
  queued = undefined;
  for (const event of pending) write(event);
  if (!running) {
    // Nothing to follow: the snapshot is the whole answer.
    stop();
    follower.close();
    return;
  }
  // A dead client socket never reports itself; a comment frame lets the page's
  // idle ceiling tell "still working" from "connection gone".
  const keepalive = setInterval(() => {
    if (open && !res.writableEnded && !res.destroyed) res.write(": keepalive\n\n");
  }, CHAT_KEEPALIVE_MS);
  keepalive.unref?.();
  const clear = (): void => clearInterval(keepalive);
  req.on("close", clear);
  res.on("close", clear);
  res.on("error", clear);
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
      tools: [...toolNames],
      revision: shared.revision,
      generation: shared.generation,
      bootId: boot.bootId,
      ...(boot.generations === undefined ? {} : { generations: boot.generations().length }),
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
        tools: toolNames,
        routes: assembly.routes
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
          ...(provider.sessionHeader === undefined ? {} : { sessionHeader: provider.sessionHeader }),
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
      maxFailures: localConfig.maxFailures ?? DEFAULT_MAX_FAILURES,
      port: readConfig(localConfigPath).port,
      actualPort: boot.actualPort(),
      // Declared, not discovered: the provider never reports capacity.
      contextWindow: profile.contextWindow,
      revision: shared.revision
    });
    return;
  }

  if (req.method === "PUT" && url.pathname === "/api/port") {
    const body = await readJson(req);
    const parsed = parsePort(body?.port);
    if (!parsed.ok) throw new HttpError(400, parsed.errors.join("；"));
    // The port we already hold is taken by us; anything else has to be free.
    if (parsed.port !== boot.actualPort() && !(await portIsFree(parsed.port))) {
      throw new HttpError(409, `端口 ${parsed.port} 已被占用`);
    }
    try {
      writeConfigPort(localConfigPath, parsed.port);
    } catch (error) {
      throw new HttpError(500, `无法写入 config.json：${error instanceof Error ? error.message : String(error)}`);
    }
    let bound: number;
    try {
      bound = await boot.rebindPort(parsed.port);
    } catch (error) {
      // Put the old preference back so the next boot agrees with this one.
      try {
        if (localConfig.port !== undefined) writeConfigPort(localConfigPath, localConfig.port);
      } catch {
        // best effort
      }
      throw new HttpError(409, `无法切换到端口 ${parsed.port}：${error instanceof Error ? error.message : String(error)}`);
    }
    localConfig = readConfig(localConfigPath);
    send(res, 200, { port: parsed.port, actualPort: bound });
    return;
  }

  if (req.method === "PUT" && url.pathname === "/api/max-failures") {
    const body = await readJson(req);
    const parsed = parseMaxFailures(body?.maxFailures);
    if (parsed === undefined) {
      throw new HttpError(400, "maxFailures 要是正整数或 \"off\"");
    }
    try {
      writeConfigMaxFailures(localConfigPath, parsed);
    } catch (error) {
      throw new HttpError(500, `无法写入 config.json：${error instanceof Error ? error.message : String(error)}`);
    }
    localConfig = readConfig(localConfigPath);
    rebuildRunner();
    send(res, 200, { maxFailures: parsed });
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
    const after = afterOf(url);
    target.refresh();
    const delta = historyDelta(target.records(), after);
    send(res, 200, {
      cell: manifest.name,
      session: target.id,
      // `head` is always whole (it can move when a new prompt is recorded);
      // `prefix` counts the body items the caller already holds, and `items`
      // is the body from there on. Without `after` the prefix is zero and this
      // is the whole transcript.
      head: delta.head,
      prefix: delta.prefix,
      items: delta.items,
      cursor: delta.cursor,
      // Explicit facts instead of a silent subset: nothing is hidden, and a
      // caller that asked for a cursor is told which records it covers.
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
    shared.session = session;
    if (title !== "") appendRecord(session, "session/title", { title });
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
    assertWritable(target);
    if (title !== target.title()) appendRecord(target, "session/title", { title });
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
      inboxes.delete(id);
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
    assertWritable(target);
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
      shared.session = session;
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

  if (req.method === "GET" && url.pathname === "/api/ui") {
    const ui = uiManifest();
    send(res, 200, {
      revision: shared.revision,
      generation: shared.generation,
      ...ui
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/events") {
    eventStream(req, res);
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/session/stream") {
    const target = sessionOf(url.searchParams.get("session"));
    followSession(req, res, target, afterOf(url));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/generations") {
    // The boot layer's generation registry: what exists, who still holds it.
    // A generation under an older boot layer reports only itself.
    const list = boot.generations?.();
    const memory = process.memoryUsage();
    send(res, 200, {
      current: shared.generation,
      revision: shared.revision,
      bootId: boot.bootId,
      events: boot.events === true ? "boot" : "generation",
      memory: { rss: memory.rss, heapUsed: memory.heapUsed },
      // Loaded module graphs cannot be unloaded; after enough generations have
      // been loaded, a process restart is the only way to reclaim them.
      restartSuggested: restartSuggested(shared.generation),
      generations: list ?? []
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/apply") {
    // Build, snapshot and swap the serving generation. The boot layer
    // serializes builds; turns already running keep finishing in their own
    // generation, which stays alive until they do.
    const result = await applyAndHandoff();
    send(res, result.ok ? 200 : 500, result);
    return;
  }

  // Wired routes, after the host's own endpoints: a wiring entry answers only
  // what it matches, and `false` falls through to the next one.
  for (const route of assembly.routes) {
    if (route.method !== req.method) continue;
    const params = matchRoute(route.pattern, url.pathname);
    if (params === undefined) continue;
    if (await route.handle({ req, res, url, params })) return;
  }

  if (url.pathname.startsWith("/api/")) throw new HttpError(404, "not_found");
  if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "method_not_allowed");

  await serveFile(staticFile(shellRoot, url.pathname), res);
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    await route(req, res);
  } catch (error: unknown) {
    const status =
      error instanceof HttpError
        ? error.status
        : error instanceof SessionFormatMismatch
          ? 409
          : error instanceof SessionVocabularyError
            ? 409
            : 500;
    const message = error instanceof Error ? error.message : String(error);
    if (status >= 500) console.error(`[cell] ${req.method} ${req.url}: ${message}`);
    if (!res.headersSent) send(res, status, { error: message });
    else if (!res.writableEnded) res.end();
  }
}

async function recover(): Promise<void> {
  await reclaimInterruptedTurns();
}

/**
 * How long a handed-off turn may hold its old generation before the handoff is
 * declared stuck. The old runner aborts at the tool boundary, so this only
 * trips when a step is wedged; saying so beats a silent dead turn.
 */
const HANDOFF_WAIT_MS = 15_000;

/**
 * Pending handoffs are shared state, not a closure: whichever generation is
 * serving drains them once the old turn has left the active map. That makes
 * adoption survive a second apply that lands before the first handoff
 * finishes, and a retired generation can never resume a turn on its own.
 *
 * The old turn finishes its `turn/end {reason:"reload"}` and clears the map;
 * this generation then continues the same turn (mode `reload`) with the new
 * runner and tools. A wedged old turn gets a visible notice and is aborted
 * again instead of disappearing.
 */
function pendingHandoffDrain(adopt: (refs: Array<{ session: string; turnId: string }>) => void): void {
  if (shared.adoptTurns !== adopt) return;
  const pending = shared.pendingHandoffs;
  if (pending === undefined || pending.length === 0) return;
  const remaining: typeof pending = [];
  for (const ref of pending) {
    const active = turns.get(ref.session);
    if (active !== undefined && active.turnId === ref.turnId) {
      if (Date.now() - ref.at > HANDOFF_WAIT_MS) {
        console.warn(`[cell] handoff ${ref.turnId} in ${ref.session}: the old turn did not leave in time`);
        try {
          const file = sessionOf(ref.session);
          appendRecord(file,
            "message/notice",
            {
              text: `热替换交接超时：旧回合 ${ref.turnId} 没有在 ${Math.round(HANDOFF_WAIT_MS / 1000)} 秒内退出，它仍在旧代码里；它结束后可以手动继续。`
            },
            { eventId: `${ref.turnId}:handoff-timeout` }
          );
          active.controller.abort();
        } catch (error) {
          console.warn(`[cell] could not record handoff timeout: ${error instanceof Error ? error.message : String(error)}`);
        }
        continue;
      }
      remaining.push(ref);
      continue;
    }
    let file: LiveSession;
    try {
      file = sessionOf(ref.session);
    } catch {
      continue;
    }
    file.refresh();
    const turn = lastTurn(file.records());
    if (turn === undefined || turn.turnId !== ref.turnId) continue;
    if (turn.end?.status !== "interrupted") continue;
    if (turn.end.reason !== "reload") continue;
    void resumeTurn(file, turn, "reload");
  }
  shared.pendingHandoffs = remaining;
}

async function shutdown(): Promise<void> {
  await jobs.shutdown();
}

/** How long a user restart waits for aborted turns to write their own ending. */
const RESTART_TURN_WAIT_MS = 2500;

/**
 * The boot layer's user restart is leaving: abort every active turn with
 * reason `restart` and let each runner write its own `turn/end`. A turn whose
 * runner does not unwind in time is closed here so the next process does not
 * find an open turn (which it would treat as a crash and auto-resume).
 */
async function prepareRestart(): Promise<number> {
  const active = [...turns.entries()];
  for (const [, turn] of active) {
    turn.restart = true;
    try {
      turn.controller.abort();
    } catch {
      // already aborted
    }
  }
  const deadline = Date.now() + RESTART_TURN_WAIT_MS;
  while (turns.size > 0 && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 25));
  }
  for (const [sessionId, activeTurn] of [...turns.entries()]) {
    try {
      const file = sessionOf(sessionId);
      file.refresh();
      const turn = lastTurn(file.records());
      if (turn !== undefined && isOpen(turn) && turn.turnId === activeTurn.turnId) {
        for (const call of danglingCalls(file.records())) {
          appendRecord(file, "tool/result", {
            ...(call.toolCallId === undefined ? {} : { toolCallId: call.toolCallId }),
            name: call.name,
            ok: false,
            preview: INTERRUPTED_RESULT
          });
        }
        appendRecord(file, "turn/interrupt", { turnId: turn.turnId, reason: "restart" }, { eventId: `${turn.turnId}:interrupt` });
        appendRecord(file,
          "turn/end",
          { turnId: turn.turnId, status: "interrupted", reason: "restart" },
          { eventId: `${turn.turnId}:end` }
        );
      }
    } catch (error) {
      console.warn(`[cell] restart: could not close turn in ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    }
    turns.delete(sessionId);
  }
  return active.length;
}

// Everything shared is committed in one place at the end of construction: a
// host that threw before this point leaves the serving generation's state
// untouched (the boot layer stages these writes until createHost returns).
const adoptHandoffs = async (refs: Array<{ session: string; turnId: string }>): Promise<void> => {
  if (refs.length === 0) return;
  const pending = (shared.pendingHandoffs ??= []);
  for (const ref of refs) pending.push({ session: ref.session, turnId: ref.turnId, from: shared.generation, at: Date.now() });
  pendingHandoffDrain(adoptHandoffs);
};
shared.protocol = GENERATION_PROTOCOL;
shared.adoptTurns = adoptHandoffs;
shared.pendingHandoffs ??= [];
shared.wakeHandoffs = () => pendingHandoffDrain(adoptHandoffs);
shared.toolNames = [...toolNames];
// Route job settlement to this generation's notifier; the next generation
// replaces the callback when it takes over.
shared.jobSettled = (job) => notifyJob(job as JobSummary);
shared.attachments ??= attachments;
shared.jobs ??= jobs;

// A single lightweight watcher drains pending handoffs. It stops itself the
// moment this generation stops being the serving one, so superseded
// generations hold no live timers.
const handoffTimer = setInterval(() => {
  if (shared.adoptTurns !== adoptHandoffs) {
    clearInterval(handoffTimer);
    return;
  }
  pendingHandoffDrain(adoptHandoffs);
}, 50);
handoffTimer.unref?.();
setTimeout(() => pendingHandoffDrain(adoptHandoffs), 0).unref?.();

/**
 * The formats of the sessions this generation would keep serving: the live
 * registry, the current session and every session with an active turn.
 *
 * A generation that cannot read one of them must not take over. The check runs
 * before the swap commits, so an unsupported format rejects the new code while
 * the old generation keeps serving — instead of the new code appending its own
 * vocabulary into an old header and producing a mixed log nobody can read.
 */
function liveFormatProblems(): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  const known = Object.keys(SESSION_FORMATS).join(", ");
  const check = (id: string, format: unknown): void => {
    if (seen.has(id)) return;
    seen.add(id);
    if (typeof format === "string" && isKnownFormat(format)) return;
    problems.push(
      `session ${id}: format ${typeof format === "string" ? `"${format}"` : "(missing)"} is not one of this build's formats (${known})`
    );
  };
  for (const [id, file] of sessions) {
    const header = (file as { header?: { format?: unknown } } | undefined)?.header;
    check(id, header?.format);
  }
  if (shared.session !== undefined) {
    const file = shared.session as { id?: unknown; header?: { format?: unknown } };
    check(typeof file.id === "string" ? file.id : "(current)", file.header?.format);
  }
  for (const id of turns.keys()) {
    if (seen.has(id)) continue;
    let format: unknown;
    try {
      format = inspectSession(dataDir, id).format;
    } catch {
      format = undefined;
    }
    check(id, format);
  }
  return problems;
}

/**
 * Pre-flight self-check the boot layer runs before this generation may serve:
 * a tool without a prompt entry, an unbuildable contract, a shell manifest
 * with no entry chunk or a live session in a format this build does not know
 * rejects the swap while the previous generation keeps serving.
 */
function verify(): void {
  for (const tool of assembly.tools) {
    if (tool.prompt.snippet.trim() === "") throw new Error(`tool ${tool.name} has no prompt snippet`);
  }
  buildContract({ id: cellId, name: manifest.name, tools: toolNames, routes: assembly.routes });
  if (existsSync(join(shellRoot, ".vite", "manifest.json")) && uiManifest().entry === undefined) {
    throw new Error("shell manifest has no entry chunk");
  }
  const problems = liveFormatProblems();
  if (problems.length > 0) {
    throw new Error(`live session format not supported by this build: ${problems.join("; ")}`);
  }
}

const modelProblem = modelUnavailable();
if (modelProblem !== undefined) console.warn(`model: ${modelProblem}; chat is disabled`);
else console.log(`model: ${profile.provider}/${profile.model} (${modelSource})`);

return { handle, recover, shutdown, prepareRestart, verify };
}
