/**
 * Command line for a cell: inspect generations or step back to one.
 *
 *   node core/cli.js status
 *   node core/cli.js log
 *   node core/cli.js rollback [generation]
 *   node core/cli.js verify
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { currentSession, openSession } from "@softlet/session";
import { CellStore, computeCoreHash, formatStatus, saveCoreHash } from "./transaction.js";
import { projectConversation } from "./conversation.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const store = new CellStore(root);
const [command, argument] = process.argv.slice(2);

function usage(): never {
  console.error("usage: node core/cli.js status|log|rollback [generation]|verify|seal|replay [session]");
  process.exit(2);
}

switch (command) {
  case "status":
    console.log(formatStatus(store));
    break;
  case "log": {
    for (const record of store.records(200).reverse()) console.log(JSON.stringify(record));
    break;
  }
  case "rollback": {
    const to = argument === undefined ? undefined : Number(argument);
    if (to !== undefined && !Number.isInteger(to)) usage();
    try {
      const { from, to: target } = store.rollback(to);
      console.log(`rolled back ${from} -> ${target}`);
    } catch (error) {
      console.error(`rollback failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    break;
  }
  case "replay": {
    const dataDir = process.env.SOFTLET_HOME ?? join(root, "data");
    const file = argument === undefined ? currentSession(dataDir, store.manifest().name ?? "cell") : openSession(dataDir, argument);
    console.log(JSON.stringify(projectConversation(file.records()), null, 2));
    break;
  }
  case "seal": {
    console.log(`sealed ${saveCoreHash(store)}`);
    break;
  }
  case "verify": {
    const status = store.verifyCore();
    console.log(`core ${status}  ${computeCoreHash(store.root)}`);
    if (status === "mismatch") process.exit(1);
    break;
  }
  default:
    usage();
}
