# Softlet

Self-growing software: one folder is one software, and it grows at runtime
through conversation.

## A cell

A cell is one folder. `node start.js` is the whole interface.

```sh
pnpm install
node start.js            # rebuilds dist/, serves http://127.0.0.1:4319
pnpm dev                 # the same host from source (tsx), no build
```

Layout, manifest, build and runtime contract: [docs/cell-v2.md](docs/cell-v2.md).
`packages/` holds every source (agent kernel, planner, session log, cell host and
its shell); `dist/` is the artifact root; `data/` is memory. There is no `app/`
directory and no instance manager — the folder is the software.

## What you can do

- **对话**: the floating ball opens the transcript. Replies stream token by
  token; tool calls and reasoning are collapsed cards. 停止 aborts the turn.
- **会话**: several sessions per cell, switchable and deletable. Sessions are
  memory, not software state — switching never changes the sources.
- **设置**: model and key status, storage path, versions, theme, and
  *退出并重建* for the loop of editing `packages/` and restarting.
- **编辑**: the five tools (`read`, `write`, `edit`, `shell`, `apply`) work on the
  whole cell. Writes land immediately; there is no candidate, no approval, no
  rollback. `apply` rebuilds the artifacts and the page reloads itself — the
  agent decides when a change becomes visible, not a file watcher.

## Making another cell

```sh
pnpm cell:new <dir> --name first     # copy this cell: sources, tools, tests, deps
pnpm cell:check <dir> [--live]       # contract + boot (+ real model turns)
pnpm cell:detach <dir>               # copy elsewhere, mask this repo, prove it lives
```

Copies drop version-control internals, `dist/`, `data/` and `.softlet/`, take a new
name and an ephemeral port, and start a fresh git repository whose initial commit
is the baseline for outside repair. No lineage is recorded.

## Verify

```sh
pnpm verify      # build + typecheck + 319 tests + HTTP smoke
pnpm test        # unit tests only; they run even when the build is broken
pnpm walkthrough # CDP browser pass (needs a running cell and headless Chrome)
```

## Repository rules

- `packages/kernel/src` is byte-identical to the import commit; see
  `packages/kernel/PROVENANCE.md` and `pnpm upstream:diff`.
- `dist/`, `data/`, `.softlet/` and `node_modules/` are ignored; no credential
  ever enters git.
- Decisions are recorded in `docs/adr/`.
