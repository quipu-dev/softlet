# @softlet/schema

Slot page schema v1: the growth surface decided in D2 (see
`spikes/d2-schema/RESULT.md`).

- `slot-schema.ts` holds the JSON Schema as a constant; `slot.schema.json` is a
  committed copy and a test asserts they are identical.
- A page at rest may have zero blocks (`blocks: []`) so a fresh instance has a
  valid `app.json`; `apply_page_patch` still requires at least one block, so a
  chat turn cannot silently empty a page.
- `applyPatch` is full replacement. The project rule is "read the whole page,
  write the whole page" — no JSON Patch, because models compute `path` badly.
- Table and field names are `^[a-z][a-z0-9_]{0,31}$`, which keeps them safe as
  SQLite identifiers and as JSON keys.
