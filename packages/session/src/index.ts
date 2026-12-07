import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Execution records, shaped after the session format this project's agent
 * runtime uses: a JSON header line followed by append-only records of
 * `{type, seq, time, data}`.
 *
 * Differences are deliberate: no compression (these files are small and meant
 * to be read with `less`), and `eventId` dedupe so a record derived from a
 * kernel event is never written twice when an approval resumes a run.
 */
export const SESSION_FORMAT_VERSION = 1;

export type SessionHeader = {
  type: "session";
  version: typeof SESSION_FORMAT_VERSION;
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

export type SessionSummary = {
  id: string;
  createdAt: number;
  title?: string;
  records: number;
};

const FILE_NAME = "session.v1.jsonl";
const CURRENT_POINTER = "current";

export function sessionsRoot(instanceDir: string): string {
  return join(instanceDir, "sessions");
}

function sessionDir(instanceDir: string, id: string): string {
  return join(sessionsRoot(instanceDir), id);
}

function sessionPath(instanceDir: string, id: string): string {
  return join(sessionDir(instanceDir, id), FILE_NAME);
}

export class SessionFile {
  readonly instanceDir: string;
  readonly header: SessionHeader;
  readonly path: string;
  #records?: SessionRecord[];
  #eventIds?: Set<string>;

  constructor(instanceDir: string, header: SessionHeader) {
    this.instanceDir = instanceDir;
    this.header = header;
    this.path = sessionPath(instanceDir, header.id);
  }

  get id(): string {
    return this.header.id;
  }

  records(): SessionRecord[] {
    if (this.#records === undefined) this.#load();
    return [...(this.#records ?? [])];
  }

  /** Title lives in the record stream so the header stays immutable. */
  title(): string | undefined {
    const titles = this.records().filter((record) => record.type === "session/title");
    const last = titles.at(-1);
    return typeof last?.data.title === "string" ? last.data.title : undefined;
  }

  append(type: string, data: Record<string, unknown>, options: { eventId?: string; time?: number } = {}): SessionRecord | undefined {
    if (options.eventId !== undefined && this.hasEvent(options.eventId)) return undefined;

    if (this.#records === undefined) this.#load();
    const records = this.#records ?? [];
    const record: SessionRecord = {
      type,
      seq: records.length + 1,
      time: options.time ?? Date.now(),
      data
    };
    if (options.eventId !== undefined) record.eventId = options.eventId;

    appendFileSync(this.path, `${JSON.stringify(record)}\n`);
    records.push(record);
    this.#eventIds?.add(record.eventId ?? "");
    return record;
  }

  hasEvent(eventId: string): boolean {
    if (this.#eventIds === undefined) this.#load();
    return this.#eventIds?.has(eventId) ?? false;
  }

  #load(): void {
    const records: SessionRecord[] = [];
    const eventIds = new Set<string>();

    if (existsSync(this.path)) {
      const lines = readFileSync(this.path, "utf8").split("\n");
      for (const [index, line] of lines.entries()) {
        if (line.trim() === "") continue;
        const record = JSON.parse(line) as SessionRecord;
        // Line 0 is the header, not a record.
        if (index === 0 && record.type === "session") continue;
        records.push(record);
        if (record.eventId !== undefined) eventIds.add(record.eventId);
      }
    }

    // Keep seq monotonic even if a line was truncated by a crash.
    if (records.length > 0) {
      const last = records.at(-1);
      if (last !== undefined && last.seq !== records.length) {
        for (const [index, record] of records.entries()) record.seq = index + 1;
      }
    }

    this.#records = records;
    this.#eventIds = eventIds;
  }
}

export function createSession(instanceDir: string, instanceId: string, options: { id?: string; now?: number } = {}): SessionFile {
  const now = options.now ?? Date.now();
  const id = options.id ?? `sess-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const header: SessionHeader = {
    type: "session",
    version: SESSION_FORMAT_VERSION,
    id,
    instanceId,
    createdAt: now
  };

  mkdirSync(sessionDir(instanceDir, id), { recursive: true });
  const file = new SessionFile(instanceDir, header);
  writeFileSync(file.path, `${JSON.stringify(header)}\n`);
  writeFileSync(join(sessionsRoot(instanceDir), CURRENT_POINTER), `${id}\n`);
  return file;
}

export function openSession(instanceDir: string, id: string): SessionFile {
  const path = sessionPath(instanceDir, id);
  if (!existsSync(path)) throw new Error(`session not found: ${id}`);

  const first = readFileSync(path, "utf8").split("\n")[0] ?? "";
  const header = JSON.parse(first) as SessionHeader;
  return new SessionFile(instanceDir, header);
}

/** Point the instance at an existing session without creating one. */
export function selectSession(instanceDir: string, id: string): SessionFile {
  const file = openSession(instanceDir, id);
  writeFileSync(join(sessionsRoot(instanceDir), CURRENT_POINTER), `${id}\n`);
  return file;
}

/** Delete a session that is not current. */
export function deleteSession(instanceDir: string, id: string): void {
  const pointer = join(sessionsRoot(instanceDir), CURRENT_POINTER);
  if (existsSync(pointer) && readFileSync(pointer, "utf8").trim() === id) {
    throw new Error("cannot delete the current session");
  }
  const dir = sessionDir(instanceDir, id);
  if (!existsSync(dir)) throw new Error(`session not found: ${id}`);
  rmSync(dir, { recursive: true, force: true });
}

/** The active session of an instance, created on first use. */
export function currentSession(instanceDir: string, instanceId: string): SessionFile {
  const pointer = join(sessionsRoot(instanceDir), CURRENT_POINTER);
  if (existsSync(pointer)) {
    const id = readFileSync(pointer, "utf8").trim();
    if (id !== "" && existsSync(sessionPath(instanceDir, id))) return openSession(instanceDir, id);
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
        const file = openSession(instanceDir, entry.name);
        return {
          id: file.id,
          createdAt: file.header.createdAt,
          ...(file.title() === undefined ? {} : { title: file.title() }),
          records: file.records().length
        };
      } catch {
        return undefined;
      }
    })
    .filter((summary): summary is SessionSummary => summary !== undefined)
    .sort((left, right) => left.createdAt - right.createdAt);
}
