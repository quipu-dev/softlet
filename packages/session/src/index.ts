import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";

/**
 * Execution records, shaped after the session format this project's agent
 * runtime uses: a JSON header line followed by append-only records of
 * `{type, seq, time, data}`.
 *
 * Differences are deliberate: no compression (these files are small and meant
 * to be read with `less`), and `eventId` dedupe so a record derived from a
 * kernel event is never written twice when an approval resumes a run.
 *
 * The format id below names the vocabulary of records (types, field shapes,
 * meanings) a file contains. It is a ULID: 48-bit millisecond timestamp +
 * 80-bit randomness. Formats are minted by whoever changes the vocabulary —
 * every cell may invent its own — so the id must not depend on a shared
 * counter or registry; `date.sequence` would hand every cell's first format of
 * the day the same name. The timestamp prefix is for people and for sorting
 * files; the reader compares ids for equality only and never infers age or
 * compatibility from them. A breaking change mints a new id; there is no
 * compatible successor and no migration is promised, so an id that is not this
 * one is refused rather than guessed at. Logs written before ids carry
 * `version: 1` and are adopted as this first format once, not as a lasting
 * compatibility promise (ADR-TVK120VX).
 */
export const SESSION_FORMAT = "01M9G0FKZQBHMSQ8QB0W9TFJ1C";

/** Crockford base32: no I, L, O or U. */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * Mint a format id. Never called by the host: a format is a committed literal,
 * so the vocabulary and its id change in the same commit. Exported so the next
 * mint (and the test below) does not hand-encode Crockford base32 wrong.
 */
export function mintSessionFormat(now: number = Date.now(), random: Uint8Array = randomBytes(10)): string {
  if (random.length < 10) throw new Error("mintSessionFormat: 10 random bytes are required");
  let time = BigInt(Math.max(0, Math.floor(now))) & ((1n << 48n) - 1n);
  const timeChars: string[] = [];
  for (let index = 0; index < 10; index += 1) {
    timeChars.unshift(CROCKFORD.charAt(Number(time & 31n)));
    time >>= 5n;
  }
  let bits = 0n;
  for (const byte of random.subarray(0, 10)) bits = (bits << 8n) | BigInt(byte);
  const randomChars: string[] = [];
  for (let index = 0; index < 16; index += 1) {
    randomChars.unshift(CROCKFORD.charAt(Number(bits & 31n)));
    bits >>= 5n;
  }
  return `${timeChars.join("")}${randomChars.join("")}`;
}

export type SessionHeader = {
  type: "session";
  /** {@link SESSION_FORMAT} as written; this build only writes that one. */
  format: string;
  id: string;
  instanceId: string;
  createdAt: number;
};

export type SessionRecord = {
  type: string;
  seq: number;
  time: number;
  data: Record<string, unknown>;
  eventId?: string;
};

/** What a session's header says about whether this build can open it. */
export type SessionState = "ok" | "unreadable-format" | "unreadable-header";

export type SessionSummary = {
  id: string;
  state: SessionState;
  /** Present when the header was readable, whatever the format says. */
  format?: string;
  createdAt?: number;
  /** The last time this session's log moved: last record time, or the file's mtime when unreadable. */
  updatedAt?: number;
  title?: string;
  records?: number;
};

/** The session is intact but written in a format this build does not read. */
export class SessionFormatMismatch extends Error {
  constructor(
    readonly sessionId: string,
    readonly found: string,
    readonly expected: string
  ) {
    super(`session ${sessionId}: format "${found}" is not "${expected}"`);
    this.name = "SessionFormatMismatch";
  }
}

/**
 * The file name is a locator, not a format identity: the format lives in the
 * header and is checked before anything is read or appended. New sessions use
 * the plain name.
 */
const FILE_NAME = "session.jsonl";
/**
 * Sessions written before the name dropped its version. They are read in place
 * and keep their name: renaming history is a migration, and this project does
 * not ship one. A directory with both files prefers {@link FILE_NAME}.
 */
const LEGACY_FILE_NAME = "session.v1.jsonl";
const CURRENT_POINTER = "current";

export function sessionsRoot(instanceDir: string): string {
  return join(instanceDir, "sessions");
}

/** Session ids are directory names, never paths. Keep old ids readable. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isValidSessionId(id: unknown): id is string {
  return typeof id === "string" && SESSION_ID.test(id) && id !== "." && id !== "..";
}

function checkedSessionId(id: string): string {
  if (!isValidSessionId(id)) throw new Error(`invalid session id: ${JSON.stringify(id)}`);
  return id;
}

/**
 * Resolve one session directory and prove it stays under the sessions root.
 * The id check is the primary boundary; the path check catches future callers
 * that hand in something other than an id.
 */
function sessionDir(instanceDir: string, id: string): string {
  const clean = checkedSessionId(id);
  const root = resolve(sessionsRoot(instanceDir));
  const dir = resolve(root, clean);
  if (dir === root || !dir.startsWith(root + sep)) {
    throw new Error(`invalid session id: ${JSON.stringify(id)}`);
  }
  try {
    if (lstatSync(dir).isSymbolicLink()) throw new Error(`session directory is a symlink: ${clean}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return dir;
}

/** The existing log for a session: the plain name, else the pre-ULID name. */
function sessionPath(instanceDir: string, id: string): string {
  const dir = sessionDir(instanceDir, id);
  const canonical = join(dir, FILE_NAME);
  if (existsSync(canonical)) return canonical;
  const legacy = join(dir, LEGACY_FILE_NAME);
  if (existsSync(legacy)) return legacy;
  return canonical;
}

/** A readable record has the shape every projection relies on. */
function isSessionRecord(value: unknown): value is SessionRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.type !== "string" || record.type === "") return false;
  if (typeof record.seq !== "number" || !Number.isInteger(record.seq) || record.seq < 1) return false;
  if (typeof record.time !== "number" || !Number.isFinite(record.time)) return false;
  if (record.data === null || typeof record.data !== "object" || Array.isArray(record.data)) return false;
  if (record.eventId !== undefined && typeof record.eventId !== "string") return false;
  return true;
}

export class SessionFile {
  readonly instanceDir: string;
  readonly header: SessionHeader;
  readonly path: string;
  #records?: SessionRecord[];
  #eventIds?: Set<string>;
  /** File size the cache was built from, so another writer can be noticed. */
  #size = -1;
  #torn = 0;
  /** A crash left the last line without a newline; the next append starts fresh. */
  #tailBroken = false;

  constructor(instanceDir: string, header: SessionHeader, path = sessionPath(instanceDir, header.id)) {
    this.instanceDir = instanceDir;
    this.header = header;
    this.path = path;
  }

  get id(): string {
    return this.header.id;
  }

  records(): SessionRecord[] {
    if (this.#records === undefined) this.#load();
    return [...(this.#records ?? [])];
  }

  /**
   * Adopt records another writer appended to this file.
   *
   * Two generations can share one log: a process that is leaving finishes a
   * turn while its successor has already cached the file, and without this the
   * successor would serve a transcript missing exactly the answer being
   * written. The log is append-only, so a full re-read is safe; a file that has
   * not grown costs one `stat`.
   */
  refresh(): void {
    if (this.#records === undefined) {
      this.#load();
      return;
    }
    let size = -1;
    try {
      size = statSync(this.path).size;
    } catch {
      return;
    }
    if (size !== this.#size) this.#load();
  }

  /** Title lives in the record stream so the header stays immutable. */
  title(): string | undefined {
    const titles = this.records().filter((record) => record.type === "session/title");
    const last = titles.at(-1);
    return typeof last?.data.title === "string" ? last.data.title : undefined;
  }

  append(type: string, data: Record<string, unknown>, options: { eventId?: string; time?: number } = {}): SessionRecord | undefined {
    // Adopt records another writer appended before computing the next seq.
    // The old check-before-refresh let two writers both emit the same seq.
    this.refresh();
    if (options.eventId !== undefined && this.hasEvent(options.eventId)) return undefined;

    const records = this.#records ?? [];
    const record: SessionRecord = {
      type,
      seq: records.length + 1,
      time: options.time ?? Date.now(),
      data
    };
    if (options.eventId !== undefined) record.eventId = options.eventId;

    const line = `${this.#tailBroken ? "\n" : ""}${JSON.stringify(record)}\n`;
    appendFileSync(this.path, line);
    this.#size += Buffer.byteLength(line);
    this.#tailBroken = false;
    records.push(record);
    if (record.eventId !== undefined && record.eventId !== "") this.#eventIds?.add(record.eventId);
    return record;
  }

  /** Lines a crash cut in half; they are skipped, not repaired. */
  get torn(): number {
    if (this.#records === undefined) this.#load();
    return this.#torn;
  }

  hasEvent(eventId: string): boolean {
    if (this.#eventIds === undefined) this.#load();
    return this.#eventIds?.has(eventId) ?? false;
  }

  #load(): void {
    const records: SessionRecord[] = [];
    const eventIds = new Set<string>();
    let torn = 0;

    if (existsSync(this.path)) {
      const raw = readFileSync(this.path, "utf8");
      this.#tailBroken = raw !== "" && !raw.endsWith("\n");
      const lines = raw.split("\n");
      for (const [index, line] of lines.entries()) {
        if (line.trim() === "") continue;
        let record: SessionRecord;
        try {
          const parsed = JSON.parse(line) as unknown;
          // Line 0 is the header, not a record.
          if (
            index === 0 &&
            parsed !== null &&
            typeof parsed === "object" &&
            !Array.isArray(parsed) &&
            (parsed as { type?: unknown }).type === "session"
          ) {
            continue;
          }
          if (!isSessionRecord(parsed)) {
            torn += 1;
            continue;
          }
          record = parsed;
        } catch {
          // A line cut in half by a crash: skip it, keep the rest.
          torn += 1;
          continue;
        }
        records.push(record);
        if (record.eventId !== undefined) eventIds.add(record.eventId);
      }
    }

    if (torn > 0) console.warn(`session ${this.id}: skipped ${torn} unreadable line(s)`);

    // Keep seq monotonic even if a line was truncated by a crash.
    if (records.length > 0) {
      const last = records.at(-1);
      if (last !== undefined && last.seq !== records.length) {
        for (const [index, record] of records.entries()) record.seq = index + 1;
      }
    }

    this.#records = records;
    this.#eventIds = eventIds;
    this.#torn = torn;
    // What the cache was built from; `refresh` compares against it.
    try {
      this.#size = statSync(this.path).size;
    } catch {
      this.#size = 0;
    }
  }
}

type HeaderRead =
  | { kind: "ok"; header: SessionHeader }
  | { kind: "unreadable" }
  | { kind: "format"; found: string; createdAt?: number };

/**
 * A header is either readable in this build's format, readable but in another
 * format, or not readable at all. Nothing here compares formats for order: an
 * unknown id may be older or newer than this build, and guessing would be the
 * misread the boundary exists to prevent.
 */
function readHeader(path: string): HeaderRead {
  let first: string;
  try {
    first = readFileSync(path, "utf8").split("\n")[0] ?? "";
  } catch {
    return { kind: "unreadable" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(first) as unknown;
  } catch {
    return { kind: "unreadable" };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { kind: "unreadable" };
  const header = raw as Record<string, unknown>;
  if (header.type !== "session" || typeof header.id !== "string" || typeof header.createdAt !== "number") {
    return { kind: "unreadable" };
  }
  const createdAt = header.createdAt;
  const format =
    typeof header.format === "string" && header.format !== ""
      ? header.format
      : header.version === 1
        ? SESSION_FORMAT
        : undefined;
  if (format === undefined) {
    const found = header.version === undefined ? "unknown" : String(header.version);
    return { kind: "format", found, createdAt };
  }
  if (format !== SESSION_FORMAT) return { kind: "format", found: format, createdAt };
  return {
    kind: "ok",
    header: {
      type: "session",
      format,
      id: header.id,
      instanceId: typeof header.instanceId === "string" ? header.instanceId : "",
      createdAt
    }
  };
}

export function createSession(instanceDir: string, instanceId: string, options: { id?: string; now?: number } = {}): SessionFile {
  const now = options.now ?? Date.now();
  const id = options.id ?? `sess-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const header: SessionHeader = {
    type: "session",
    format: SESSION_FORMAT,
    id,
    instanceId,
    createdAt: now
  };

  const dir = sessionDir(instanceDir, id);
  mkdirSync(dir, { recursive: true });
  // A new session always gets the plain name, even if this id somehow has a
  // legacy file lying around.
  const file = new SessionFile(instanceDir, header, join(dir, FILE_NAME));
  writeFileSync(file.path, `${JSON.stringify(header)}\n`);
  writeFileSync(join(sessionsRoot(instanceDir), CURRENT_POINTER), `${id}\n`);
  return file;
}

/**
 * Open a session this build reads. A file in another format is refused with
 * {@link SessionFormatMismatch} instead of being projected with the wrong
 * vocabulary; the caller may report it, but must not convert or overwrite it.
 */
export function openSession(instanceDir: string, id: string): SessionFile {
  const path = sessionPath(instanceDir, id);
  if (!existsSync(path)) throw new Error(`session not found: ${id}`);

  const read = readHeader(path);
  if (read.kind === "unreadable") throw new Error(`session header unreadable: ${id}`);
  if (read.kind === "format") throw new SessionFormatMismatch(id, read.found, SESSION_FORMAT);
  if (read.header.id !== id) throw new Error(`session header id does not match ${id}`);
  return new SessionFile(instanceDir, read.header, path);
}

/**
 * The file's last write, used when its records cannot be read. This is the only
 * age signal left for a format this build does not know.
 */
function modifiedAt(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

/** What this build can say about a session without opening it. Never throws for format or header damage. */
export function inspectSession(instanceDir: string, id: string): SessionSummary {
  const path = sessionPath(instanceDir, id);
  if (!existsSync(path)) throw new Error(`session not found: ${id}`);

  const read = readHeader(path);
  if (read.kind === "unreadable") {
    const updatedAt = modifiedAt(path);
    return { id, state: "unreadable-header", ...(updatedAt === undefined ? {} : { updatedAt }) };
  }
  if (read.kind === "format") {
    const updatedAt = modifiedAt(path);
    return {
      id,
      state: "unreadable-format",
      format: read.found,
      ...(read.createdAt === undefined ? {} : { createdAt: read.createdAt }),
      ...(updatedAt === undefined ? {} : { updatedAt })
    };
  }
  if (read.header.id !== id) {
    const updatedAt = modifiedAt(path);
    return { id, state: "unreadable-header", ...(updatedAt === undefined ? {} : { updatedAt }) };
  }
  try {
    const file = new SessionFile(instanceDir, read.header);
    const records = file.records();
    const title = file.title();
    return {
      id,
      state: "ok",
      format: read.header.format,
      createdAt: read.header.createdAt,
      updatedAt: records.at(-1)?.time ?? read.header.createdAt,
      ...(title === undefined ? {} : { title }),
      records: records.length
    };
  } catch {
    const updatedAt = modifiedAt(path);
    return { id, state: "unreadable-header", ...(updatedAt === undefined ? {} : { updatedAt }) };
  }
}

/** Point the instance at an existing session without creating one. */
export function setCurrentSession(instanceDir: string, id: string): void {
  const clean = checkedSessionId(id);
  if (!existsSync(sessionPath(instanceDir, clean))) throw new Error(`session not found: ${clean}`);
  writeFileSync(join(sessionsRoot(instanceDir), CURRENT_POINTER), `${clean}\n`);
}

export function selectSession(instanceDir: string, id: string): SessionFile {
  const file = openSession(instanceDir, id);
  setCurrentSession(instanceDir, file.id);
  return file;
}

/** Delete a session that is not current. */
export function deleteSession(instanceDir: string, id: string): void {
  const clean = checkedSessionId(id);
  const pointer = join(sessionsRoot(instanceDir), CURRENT_POINTER);
  if (existsSync(pointer) && readFileSync(pointer, "utf8").trim() === clean) {
    throw new Error("cannot delete the current session");
  }
  const dir = sessionDir(instanceDir, clean);
  if (!existsSync(dir)) throw new Error(`session not found: ${clean}`);
  rmSync(dir, { recursive: true, force: true });
}

/** The active session of an instance, created on first use. */
export function currentSession(instanceDir: string, instanceId: string): SessionFile {
  const pointer = join(sessionsRoot(instanceDir), CURRENT_POINTER);
  if (existsSync(pointer)) {
    const id = readFileSync(pointer, "utf8").trim();
    if (isValidSessionId(id)) {
      let present = false;
      try {
        present = existsSync(sessionPath(instanceDir, id));
      } catch {
        present = false;
      }
      if (present) {
        try {
          return openSession(instanceDir, id);
        } catch (error) {
          // Neither a crash-destroyed header nor a format this build does not
          // read may keep the cell from starting; the old files stay untouched
          // and remain visible through `inspectSession`.
          const why =
            error instanceof SessionFormatMismatch
              ? `format "${error.found}" is not "${error.expected}"`
              : "unreadable header";
          console.warn(`session ${id}: ${why}; starting a new session, old files untouched`);
        }
      }
    }
  }
  return createSession(instanceDir, instanceId);
}

export function listSessions(instanceDir: string): SessionSummary[] {
  const root = sessionsRoot(instanceDir);
  if (!existsSync(root)) return [];

  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      try {
        return inspectSession(instanceDir, entry.name);
      } catch {
        // A directory that lost its file is reported, not hidden.
        return { id: entry.name, state: "unreadable-header" as const };
      }
    })
    // Most recently touched first: the session someone just used is the one
    // they are looking for, whatever its creation time. Ties fall back to
    // creation time and then id, so polling never reshuffles equal rows.
    .sort((left, right) => {
      const leftTime = left.updatedAt ?? Number.NEGATIVE_INFINITY;
      const rightTime = right.updatedAt ?? Number.NEGATIVE_INFINITY;
      if (leftTime !== rightTime) return rightTime > leftTime ? 1 : -1;
      const leftCreated = left.createdAt ?? Number.NEGATIVE_INFINITY;
      const rightCreated = right.createdAt ?? Number.NEGATIVE_INFINITY;
      if (leftCreated !== rightCreated) return rightCreated > leftCreated ? 1 : -1;
      if (left.id === right.id) return 0;
      return right.id > left.id ? 1 : -1;
    });
}
