# Softlet

Self-growing software: one engine, one folder per software instance, features
that grow at runtime through conversation.

Current state: **M1** — the web vertical slice works end to end. Say something,
approve the page change, fill in the form, restart the host: the page and the
rows are still there.

## Run it

```sh
pnpm install
pnpm start          # builds everything, then serves http://127.0.0.1:4319
```

The planner needs a model. Put a DeepSeek key in
`<home>/.config/softlet/credentials.env` (mode 600), where `<home>` is the
operator's home directory:

```
DEEPSEEK_API_KEY=sk-...
# optional: DEEPSEEK_MODEL=..., DEEPSEEK_BASE_URL=...
```

Without a key the host still boots and the whole loop still runs, but the
planner only answers — the page does not grow. `GET /health` says which planner
is wired.

## Verify

```sh
pnpm verify      # build + typecheck + tests + HTTP smoke
pnpm e2e:m1      # grow -> restart -> approve -> insert -> restart -> still there
pnpm e2e:live    # the same loop against the configured model (skips without a key)
pnpm spike:d2    # the schema comparison that chose the page format
```

## Layout

```
apps/web/           React two-pane shell: chat, canvas, approval card
apps/host/          local host: HTTP surface, growth tools, instance runners
packages/kernel/    agent runtime, absorbed from @agentic-kernel/core 0.9.0
packages/planner/   AI SDK planner (one structured action per turn)
packages/schema/    slot page schema v1: types, JSON Schema, patch helpers
packages/store/     instance folders, node:sqlite data, durable StateStore
spikes/d2-schema/   the AMIS-vs-slot experiment and its result
tests/e2e/          kernel-level and growth-loop acceptance
tests/live/         real-model acceptance
tools/              smoke run, upstream diff
```

## How it fits together

```
browser  ──HTTP──▶  host (127.0.0.1)
                      ├─ kernel engine + planner ──▶ DeepSeek
                      ├─ tools: read_page / apply_page_patch (approval) / ensure_columns
                      └─ instances/<id>/{app.json, data.sqlite, history/, state/}
```

A turn produces one structured action. Page writes require approval; approving
resumes the same run from the persisted state, even after a restart. Every page
write snapshots the previous `app.json` into `history/` — the UI for that
arrives in M2.

## Repository rules

- `packages/kernel/src` is byte-identical to the import commit; see
  `packages/kernel/PROVENANCE.md` and `pnpm upstream:diff`.
- `instances/`, `.tmp/` and `dist/` are ignored; no credential ever enters git.
- The page format is the slot schema in `packages/schema`, not AMIS; the reason
  is in `spikes/d2-schema/RESULT.md`.
