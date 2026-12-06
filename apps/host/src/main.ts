import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createDeepSeekPlanner, createScriptPlanner } from "@softlet/planner";
import { migrateAll, resolveHome } from "@softlet/store";
import { discoverModel, loadModelSettings } from "./config.js";
import { createHostServer, DEFAULT_PORT } from "./server.js";

const port = Number(process.env.PORT ?? DEFAULT_PORT);
const home = resolveHome();
const settings = loadModelSettings();

mkdirSync(join(home, "instances"), { recursive: true });

// Instance format migrations run once at boot; each instance is backed up first.
const migrations = migrateAll(home);
for (const migration of migrations) {
  console.log(
    `instance ${migration.id}: format ${migration.from} -> ${migration.to}` +
      (migration.backup === undefined ? "" : ` (backup: ${migration.backup})`)
  );
}

let planner = createScriptPlanner();
let plannerInfo: { kind: "ai" | "script"; model?: string; source?: string } = { kind: "script" };

if (settings !== undefined) {
  try {
    const { model, available } = await discoverModel(settings);
    planner = createDeepSeekPlanner({ apiKey: settings.apiKey, baseURL: settings.baseURL, model });
    plannerInfo = { kind: "ai", model, source: settings.source };
    console.log(`planner: deepseek ${model} from ${settings.source} (${available.length} models available)`);
  } catch (error) {
    console.warn(
      `planner: model discovery failed (${error instanceof Error ? error.message : String(error)}), falling back to the script planner`
    );
  }
} else {
  console.log("planner: no credentials found, using the script planner");
}

const server = createHostServer({ home, planner, plannerInfo });
server.listen(port, "127.0.0.1", () => {
  console.log(`softlet host on http://127.0.0.1:${port} (home: ${home}, planner: ${plannerInfo.kind})`);
});
