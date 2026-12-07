/**
 * Command line for a cell: identity, replay, or a quick status.
 *
 *   node core/cli.js status
 *   node core/cli.js verify
 *   node core/cli.js replay [session]
 *   node core/cli.js seal
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { currentSession, listSessions, openSession } from "@softlet/session";
import { computeCoreHash, saveCoreHash, verifyCore } from "./core.js";
import { projectConversation } from "./conversation.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "agent.json"), "utf8")) as { name: string };
const dataDir = process.env.SOFTLET_HOME ?? join(root, "data");
const [command, argument] = process.argv.slice(2);

function usage(): never {
  console.error("usage: node core/cli.js status|verify|replay [session]|seal");
  process.exit(2);
}

switch (command) {
  case "status": {
    const session = currentSession(dataDir, manifest.name);
    console.log(`cell ${manifest.name}`);
    console.log(`core ${verifyCore(root)}`);
    console.log(`session ${session.id} (${session.records().length} records, ${listSessions(dataDir).length} sessions)`);
    break;
  }
  case "verify": {
    const status = verifyCore(root);
    console.log(`core ${status}  ${computeCoreHash(root)}`);
    if (status === "mismatch") process.exit(1);
    break;
  }
  case "replay": {
    const file = argument === undefined ? currentSession(dataDir, manifest.name) : openSession(dataDir, argument);
    console.log(JSON.stringify(projectConversation(file.records(), { model: undefined }), null, 2));
    break;
  }
  case "seal": {
    console.log(`sealed ${saveCoreHash(root)}`);
    break;
  }
  default:
    usage();
}

export {};
