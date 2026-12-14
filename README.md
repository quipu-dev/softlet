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
`packages/` holds every source (agent kernel, planner, session log, cell host
and the shell package); `dist/` is the artifact root; `data/` is memory. There is no `app/`
directory and no instance manager — the folder is the software.

## What you can do

- **对话**: the draggable floating ball opens the transcript. Replies stream
  token by token; tool calls and reasoning are collapsed cards. 停止 aborts the
  turn; while it runs, 插话 sends a message into the running turn. Clicking
  outside the floating layer does not dismiss it; the `×` does.
- **会话**: several sessions per cell, switchable, renameable and deletable.
  Sessions are memory, not software state — switching never changes the sources.
- **设置**: the settings tab picks a provider/model from the machine catalog and
  edits the profile (thinking strength, base URL, temperature, max output
  tokens). Fields are grouped by the file they write: this cell, this browser,
  this host. Defaults live outside the folder in
  `~/.config/softlet/models.json` + `settings.json`; `config.json` only holds a
  complete pin. The key stays outside the folder.
- **编辑**: the agent tools work on the whole cell. Writes land immediately;
  there is no candidate, no approval, no rollback. `apply` rebuilds the
  artifacts and the page offers a refresh — the agent decides when a change
  becomes visible, not a file watcher.

## Capabilities

`catalog/` is this cell's capability map: one Markdown file per capability, with
a one-line `description` and a body that is read on demand. It travels with the
cell because it is tracked; different branches carry different catalogs. There
is no central index and no tool — `ls catalog/` and `grep '^description:'` are
the list.

## Making another cell

```sh
pnpm cell:new <dir> --name first          # copy this cell's git view; install its deps there
# the child has no model pin, so it follows this machine's ~/.config/softlet defaults
pnpm cell:check <dir> [--live]            # contract + boot (+ real model turns)
pnpm cell:detach <dir>                    # copy elsewhere, mask this repo, prove it lives
```

Copies drop version-control internals, `dist/`, `data/`, `.softlet/` and
`node_modules/`, take a new name and an ephemeral port, and start a fresh git
repository whose initial commit is the baseline for outside repair. The copy is
what `git clone` would hand over: run `pnpm install` in it, then `node start.js`
does the first build. No lineage is recorded. `cell:check` is the full acceptance.

## Verify

```sh
pnpm verify      # build + typecheck + tests + copy/build e2e + HTTP smoke
pnpm test        # unit tests only; they run even when the build is broken
pnpm test:e2e    # copy -> clean build -> boot (needs a working toolchain)
pnpm walkthrough # CDP browser pass (needs a running cell and headless Chrome)
```

## Repository rules

- `packages/kernel` is a fork of `@agentic-kernel/core` 0.9.0; upstream is a
  donor, not a tracked base. See `packages/kernel/PROVENANCE.md` and ADR-JJKD3XG0.
- `dist/`, `data/`, `.softlet/` and `node_modules/` are ignored; no credential
  ever enters git.
- Decisions are recorded in `docs/adr/`.
