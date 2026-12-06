import { ToolRegistry, type JsonObject } from "@softlet/kernel";
import { applyPatch, applyPatchSchema, tablesIn, type FieldKind } from "@softlet/schema";
import { ensureTable, type Instance } from "@softlet/store";

const IDENTIFIER = "^[a-z][a-z0-9_]{0,31}$";

/**
 * The three growth tools. They are host-owned: the kernel only schedules them,
 * checks their schemas and asks for approval. Every side effect lands in the
 * instance directory, not in memory.
 */
export function createInstanceTools(instance: Instance): ToolRegistry {
  const registry = new ToolRegistry();

  registry.register({
    name: "read_page",
    description: "读取当前页面的槽位 JSON。改页面前先读一次，避免覆盖用户刚改过的东西。",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    sideEffectLevel: "read",
    requiredScopes: ["page.read"],
    execute: async () => instance.page() as unknown as JsonObject
  });

  registry.register({
    name: "apply_page_patch",
    description:
      "用新的 blocks 全量替换页面。旧页面会先快照进 history/，所以可以放心重写。新增功能时调用它。",
    inputSchema: applyPatchSchema,
    sideEffectLevel: "write",
    requiredScopes: ["page.write"],
    execute: async (args) => {
      const result = applyPatch(instance.page(), args);
      if (!result.ok) {
        throw new Error(`page_patch_invalid: ${result.errors.join("; ")}`);
      }
      instance.savePage(result.page, "apply_page_patch");
      return { ok: true, page: result.page } as unknown as JsonObject;
    }
  });

  registry.register({
    name: "ensure_columns",
    description: "确保某张表存在，并补齐缺失的列（只加不删）。表必须已经出现在页面里。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["table", "columns"],
      properties: {
        table: { type: "string", pattern: IDENTIFIER },
        columns: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["name", "kind"],
            properties: {
              name: { type: "string", pattern: IDENTIFIER },
              kind: { enum: ["number", "text", "datetime", "boolean"] }
            }
          }
        }
      }
    },
    sideEffectLevel: "write",
    requiredScopes: ["data.write"],
    execute: async (args) => {
      const table = String(args.table);
      if (!tablesIn(instance.page()).includes(table)) {
        throw new Error(`unknown_table: 页面里还没有表 ${table}，请先 apply_page_patch`);
      }

      const requested = args.columns as { name: string; kind: FieldKind }[];
      const columns = ensureTable(
        instance.db(),
        table,
        requested.map((column) => ({ name: column.name, kind: column.kind }))
      );
      return { table, columns } as unknown as JsonObject;
    }
  });

  return registry;
}
