/**
 * Slot page schema v1, as a JSON Schema document.
 *
 * This constant is the single source of truth: `slot.schema.json` next to the
 * package is a committed copy used by documentation and the D2 spike, and a
 * test asserts the two are identical.
 */
export const pageSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  additionalProperties: false,
  required: ["version", "title", "blocks"],
  properties: {
    version: { const: 1 },
    title: { type: "string", minLength: 1 },
    blocks: {
      type: "array",
      minItems: 0,
      items: {
        oneOf: [
          { $ref: "#/$defs/form" },
          { $ref: "#/$defs/table" },
          { $ref: "#/$defs/chart" },
          { $ref: "#/$defs/stat" }
        ]
      }
    }
  },
  $defs: {
    fieldName: { type: "string", pattern: "^[a-z][a-z0-9_]{0,31}$" },
    form: {
      type: "object",
      additionalProperties: false,
      required: ["type", "title", "table", "submitLabel", "fields"],
      properties: {
        type: { const: "form" },
        title: { type: "string", minLength: 1 },
        table: { $ref: "#/$defs/fieldName" },
        submitLabel: { type: "string", minLength: 1 },
        fields: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["name", "label", "kind"],
            properties: {
              name: { $ref: "#/$defs/fieldName" },
              label: { type: "string", minLength: 1 },
              kind: { enum: ["number", "text", "datetime", "boolean"] },
              required: { type: "boolean" }
            }
          }
        }
      }
    },
    table: {
      type: "object",
      additionalProperties: false,
      required: ["type", "title", "table", "pageSize", "columns"],
      properties: {
        type: { const: "table" },
        title: { type: "string", minLength: 1 },
        table: { $ref: "#/$defs/fieldName" },
        pageSize: { type: "integer", minimum: 1, maximum: 200 },
        columns: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["name", "label"],
            properties: {
              name: { $ref: "#/$defs/fieldName" },
              label: { type: "string", minLength: 1 }
            }
          }
        }
      }
    },
    chart: {
      type: "object",
      additionalProperties: false,
      required: ["type", "title", "table", "chartType", "xField", "yField", "aggregate", "rangeDays"],
      properties: {
        type: { const: "chart" },
        title: { type: "string", minLength: 1 },
        table: { $ref: "#/$defs/fieldName" },
        chartType: { enum: ["bar", "line"] },
        xField: { $ref: "#/$defs/fieldName" },
        yField: { $ref: "#/$defs/fieldName" },
        aggregate: { enum: ["sum", "count", "avg"] },
        rangeDays: { type: "integer", minimum: 1, maximum: 365 }
      }
    },
    stat: {
      type: "object",
      additionalProperties: false,
      required: ["type", "title", "table", "aggregate", "field", "rangeDays"],
      properties: {
        type: { const: "stat" },
        title: { type: "string", minLength: 1 },
        table: { $ref: "#/$defs/fieldName" },
        aggregate: { enum: ["sum", "count", "avg"] },
        field: { $ref: "#/$defs/fieldName" },
        rangeDays: { type: "integer", minimum: 1, maximum: 365 }
      }
    }
  }
};
