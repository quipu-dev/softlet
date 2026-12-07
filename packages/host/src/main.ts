import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { migrateAll, resolveHome } from "@softlet/store";
import { createHostServer, DEFAULT_PORT } from "./server.js";
import { ModelService } from "./model-service.js";

const port = Number(process.env.PORT ?? DEFAULT_PORT);
const home = resolveHome();

mkdirSync(join(home, "instances"), { recursive: true });

// Instance format migrations run once at boot; each instance is backed up first.
const migrations = migrateAll(home);
for (const migration of migrations) {
  console.log(
    `instance ${migration.id}: format ${migration.from} -> ${migration.to}` +
      (migration.backup === undefined ? "" : ` (backup: ${migration.backup})`)
  );
}

const models = await ModelService.create();
const config = models.config();
console.log(
  `planner: ${models.info.kind}` +
    (models.info.model === undefined ? "" : ` ${models.info.model}`) +
    (models.info.reasoning === undefined ? "" : ` (reasoning: ${models.info.reasoning})`) +
    `; key: ${config.key.configured ? (config.key.source ?? "configured") : "missing"}` +
    `; profile: ${config.profileSource}`
);
if (config.warning !== undefined) console.warn(`model: ${config.warning}`);

const server = createHostServer({ home, planner: models.planner, plannerInfo: models.info, models });
server.listen(port, "127.0.0.1", () => {
  // Port 0 asks the OS for a free one, so the bound address is the real answer.
  const address = server.address();
  const actual = typeof address === "object" && address !== null ? address.port : port;
  // The launcher reports `starting`; the running software reports its address.
  const cellRoot = process.env.SOFTLET_CELL_ROOT;
  if (cellRoot !== undefined) {
    mkdirSync(join(cellRoot, ".softlet"), { recursive: true });
    writeFileSync(
      join(cellRoot, ".softlet", "run.json"),
      `${JSON.stringify({ state: "listening", pid: process.pid, port: actual, startedAt: new Date().toISOString() }, null, 2)}\n`
    );
  }
  console.log(`softlet host on http://127.0.0.1:${actual} (home: ${home}, planner: ${models.info.kind})`);
});
