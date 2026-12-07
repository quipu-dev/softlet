/**
 * Command line for a cell: identity, replay, or a quick status.
 *
 *   node dist/cell-host/cli.js status
 *   node dist/cell-host/cli.js replay [session]
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { currentSession, listSessions, openSession } from "@softlet/session";
import { projectConversation } from "./conversation.js";

// `dist/<package>/cli.js`; the launcher sets this so the CLI works from any cwd.
const CELL_ROOT = process.env.SOFTLET_CELL_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const manifest = JSON.parse(readFileSync(join(CELL_ROOT, "agent.json"), "utf8")) as { name: string; data?: string };
const dataDir = process.env.SOFTLET_HOME ?? join(CELL_ROOT, manifest.data ?? "data");
const [command, argument] = process.argv.slice(2);

function usage(): never {
  console.error("usage: node dist/cell-host/cli.js status|replay [session]");
  process.exit(2);
}

switch (command) {
  case "status": {
    const session = currentSession(dataDir, manifest.name);
    console.log(`cell ${manifest.name}`);
    console.log(`session ${session.id} (${session.records().length} records, ${listSessions(dataDir).length} sessions)`);
    break;
  }
  case "replay": {
    const file = argument === undefined ? currentSession(dataDir, manifest.name) : openSession(dataDir, argument);
    console.log(JSON.stringify(projectConversation(file.records(), { model: undefined }), null, 2));
    break;
  }
  default:
    usage();
}

export {};
