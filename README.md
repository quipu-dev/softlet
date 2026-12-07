# Softlet

Self-growing software: one engine, one folder per instance, features that grow
at runtime through conversation.

Current state: **M2–M4 done**. The canvas is the software. A floating ball holds
the conversation and a quick switcher; the home and settings screens are full
pages. Every turn is recorded, every page write is undoable, and instances can
be exported, imported and migrated.

## Cell

A cell is one folder, one software, runnable without this repo:

```sh
pnpm cell:new ../my-cell --name my-cell   # from the template
pnpm cell:trim <dir> --name first          # a full peer, copied from this cell
pnpm cell:check ../my-cell     # contract + boot check
pnpm cell:detach ../my-cell    # copy elsewhere, mask the repo, prove it lives
cd ../my-cell && node start.js # temporary port, address in .softlet/run.json
```

Layout, manifest fields, build and runtime contract are in [docs/cell-v2.md](docs/cell-v2.md).
The cell ships its own `packages/` sources and real `node_modules`, rebuilds
`dist/` on start, and keeps `app/` as plain source served directly. The key
stays outside the folder. Writes land in `app/` immediately; the conversation is
kept as messages, and a cell can hold several sessions and switch between them.

## Run it

```sh
pnpm install
node start.js       # rebuilds dist/, serves http://127.0.0.1:4319
pnpm dev            # same host from source via tsx (no build)
```

The repo is itself a cell: `agent.json` + `start.js` at the root, sources under
`packages/`, artifacts under `dist/`. `pnpm start` is an alias for
`node start.js`.

The planner needs a model. Put a DeepSeek key in
`<home>/.config/softlet/credentials.env` (mode 600):

```
DEEPSEEK_API_KEY=sk-...
```

Model, base URL, reasoning, temperature and output cap live in
`<home>/.config/softlet/settings.json` (mode 600) and are edited under
**设置 → 模型**. The env vars `DEEPSEEK_MODEL` / `DEEPSEEK_BASE_URL` only seed the
first boot; once `settings.json` exists it is authoritative. Keys are never
returned to the browser.

Without a key the host still boots and the loop still runs, but the planner only
answers — the page does not grow. `GET /health` says which planner is wired.

## What you can do

- **Home** (`#/`): cards for every software (blocks, tables, rows, last
  activity), search, samples in the empty state.
- **Software** (`#/s/<id>`): canvas only. The ball in the corner opens
  *对话* (conversation and execution transcript) and *快捷* (switch software,
  new, home, settings). Top-left pill opens the switcher; top-right holds
  history and single-step undo/redo.
- **Settings** (`#/settings`): instances (open, rename, export, delete,
  import), model status, storage paths and versions, theme, about.
- Replies stream token by token over SSE (`/messages/stream`); thinking and tool
  cards are behind 设置 → 通用 → 显示执行细节. 停止 aborts the model call.
- Writes apply immediately (no approval gate, see `docs/adr/0012-remove-approval-gate.md`).
  Every page write is a version: undo/redo step through the cursor, the history
  drawer lists all of them. Row deletes are soft and have their own recycle bin;
  deleted instances wait in `.trash` and can be restored from settings.

## Verify

```sh
pnpm verify      # build + typecheck + 381 tests + HTTP smoke
pnpm e2e:m1      # grow -> restart -> approve -> insert -> restart -> still there
pnpm e2e:live    # same loop against the configured model (skips without a key)
pnpm e2e:stream  # streaming acceptance: time-to-first-token, frame mix, page grew
pnpm spike:d2    # the schema comparison that chose the page format
pnpm walkthrough # browser QA over CDP (needs a running host and headless Chrome)
```

## Browser QA

```sh
pnpm start
google-chrome --headless=new --remote-debugging-port=9222 \
  --user-data-dir=.tmp/chrome-profile --window-size=1440,900 about:blank &
pnpm walkthrough                      # screenshots + console errors
WALKTHROUGH_LIVE=1 pnpm walkthrough   # also lets the real model grow a page
```

Screenshots land in `.tmp/walkthrough/`. The walkthrough drives the real DOM over
CDP, so it catches layout and runtime errors that jsdom cannot.

## Layout

```
packages/web/           React shell: home, settings, canvas, floating ball panel
packages/host/          local host: HTTP API, growth/data tools, runners, lock
packages/kernel/    agent runtime, absorbed from @agentic-kernel/core 0.9.0
packages/planner/   AI SDK planner (one structured action per turn)
packages/schema/    slot page schema v1: types, JSON Schema, patch helpers
packages/store/     instance folders, sqlite data, durable StateStore,
                    snapshots, migration, export/import bundles
packages/session/   append-only execution records (one file per instance)
docs/adr/           architecture decision records
tools/walkthrough.ts  CDP browser walkthrough: screenshots + console errors
spikes/d2-schema/   the AMIS-vs-slot experiment and its result
tests/e2e/          kernel-level and growth-loop acceptance
tests/live/         real-model acceptance
```

## On disk

```
instances/
  instances/<id>/
    instance.json     id, name, formatVersion, timestamps
    app.json          the slot page (single source of truth)
    versions/<n>/     every page version; state/versions.json holds the cursor
    data.sqlite       rows; deletes are soft (archived_at)
    sessions/<sid>/   session.v1.jsonl (header + records)
    state/            durable kernel state, run logs, pending-approval meta
  .backups/           pre-migration copies
  .trash/             deleted instances
```

Instance format migrations run at boot and back up the directory first.

## Repository rules

- `packages/kernel/src` is byte-identical to the import commit; see
  `packages/kernel/PROVENANCE.md` and `pnpm upstream:diff`.
- `instances/`, `.tmp/` and `dist/` are ignored; no credential ever enters git.
- The page format is the slot schema in `packages/schema`, not AMIS; the reason
  is in `spikes/d2-schema/RESULT.md`.
