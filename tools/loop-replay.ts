/**
 * Print the message list a cell would send for a session.
 *
 *   pnpm loop:replay <cell-dir> [session-id]
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { currentSession, openSession } from "@softlet/session";
import { projectConversation } from "../packages/cell-host/src/conversation.js";

const [dir, id] = process.argv.slice(2);
if (dir === undefined) {
  console.error("usage: pnpm loop:replay <cell-dir> [session-id]");
  process.exit(2);
}

const root = resolve(dir);
const manifest = JSON.parse(readFileSync(join(root, "agent.json"), "utf8")) as { name?: string };
const dataDir = process.env.SOFTLET_HOME ?? join(root, "data");
const session = id === undefined ? currentSession(dataDir, manifest.name ?? "cell") : openSession(dataDir, id);
console.log(JSON.stringify(projectConversation(session.records()), null, 2));
