import { ToolRegistry, type JsonObject } from "@softlet/kernel";
import { applyPatch, applyPatchSchema, tablesIn, type FieldKind } from "@softlet/schema";
import {
  archiveRow,
  countRows,
  ensureTable,
  listRows,
  tableExists,
  updateRow,
  type Instance
} from "@softlet/store";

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
    description:
      "读取当前页面的槽位 JSON。通常一个回合读一次即可；工具结果里已经包含页面时不要重复读。",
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

  registry.register({
    name: "query_rows",
    description: "读取某张表的数据（默认只读未删除的行）。改数据前先查一下，不要凭空猜 id。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["table"],
      properties: {
        table: { type: "string", pattern: IDENTIFIER },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        offset: { type: "integer", minimum: 0 },
        includeArchived: { type: "boolean" }
      }
    },
    sideEffectLevel: "read",
    requiredScopes: ["data.read"],
    execute: async (args) => {
      const table = String(args.table);
      if (!tablesIn(instance.page()).includes(table)) {
        throw new Error(`unknown_table: 页面里没有表 ${table}`);
      }

      const db = instance.db();
      if (!tableExists(db, table)) return { table, items: [], total: 0 } as unknown as JsonObject;

      const limit = typeof args.limit === "number" ? args.limit : 20;
      const offset = typeof args.offset === "number" ? args.offset : 0;
      const includeArchived = args.includeArchived === true;
      return {
        table,
        items: listRows(db, table, { limit, offset, includeArchived }),
        total: countRows(db, table, { includeArchived })
      } as unknown as JsonObject;
    }
  });

  registry.register({
    name: "update_row",
    description: "修改某一行的一个或多个字段。只改用户明确说要改的字段。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["table", "rowId", "values"],
      properties: {
        table: { type: "string", pattern: IDENTIFIER },
        rowId: { type: "integer", minimum: 1 },
        values: { type: "object", additionalProperties: true }
      }
    },
    sideEffectLevel: "write",
    requiredScopes: ["data.write"],
    execute: async (args) => {
      const table = String(args.table);
      if (!tablesIn(instance.page()).includes(table)) {
        throw new Error(`unknown_table: 页面里没有表 ${table}`);
      }

      const row = updateRow(instance.db(), table, Number(args.rowId), asValues(args.values));
      if (row === undefined) throw new Error(`row_not_found: ${table}#${String(args.rowId)}`);
      return { ok: true, row } as unknown as JsonObject;
    }
  });

  registry.register({
    name: "delete_row",
    description: "删除某一行（软删除，可恢复）。这是破坏性操作，必须向用户说明将删除哪一行。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["table", "rowId"],
      properties: {
        table: { type: "string", pattern: IDENTIFIER },
        rowId: { type: "integer", minimum: 1 }
      }
    },
    sideEffectLevel: "destructive",
    requiredScopes: ["data.write"],
    execute: async (args) => {
      const table = String(args.table);
      if (!tablesIn(instance.page()).includes(table)) {
        throw new Error(`unknown_table: 页面里没有表 ${table}`);
      }

      const id = Number(args.rowId);
      const archived = archiveRow(instance.db(), table, id);
      if (!archived) throw new Error(`row_not_found: ${table}#${id}`);
      return { ok: true, table, rowId: id, archived: true } as unknown as JsonObject;
    }
  });

  return registry;
}

function asValues(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
