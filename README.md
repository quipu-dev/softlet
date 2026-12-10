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

- **对话**: the draggable floating ball opens the transcript. Replies stream
  token by token; tool calls and reasoning are collapsed cards. 停止 aborts the
  turn. Clicking outside the floating layer does not dismiss it; the `×` does.
- **会话**: several sessions per cell, switchable and creatable. Search and
  delete are not part of this cell. Sessions are memory, not software state —
  switching never changes the sources.
- **设置**: the third tab picks a provider/model from the machine catalog,
  edits the profile (thinking strength, base URL, temperature, max output
  tokens), and offers *退出并重建*
  for the loop of editing `packages/`. Defaults live outside the folder in
  `~/.config/softlet/models.json` + `settings.json`; `config.json` only holds a
  complete pin. The key stays outside the folder.
- **编辑**: the tools (`read`, `write`, `edit`, `shell`, `apply`) work on the
  whole cell. Writes land immediately; there is no candidate, no approval, no
  rollback. `apply` rebuilds the artifacts and the page offers a refresh — the
  agent decides when a change becomes visible, not a file watcher.

## Capabilities

`catalog/` is this cell's capability map: one Markdown file per capability, with
a one-line `description` and a body that is read on demand. It travels with the
cell because it is tracked; different branches carry different catalogs. There
is no central index and no tool — `ls catalog/` and `grep '^description:'` are
the list.

## Making another cell

This cell has no factory gestures. Use the main repository's `cell:new`, or copy
the folder, give it a new `agent.json` name and port, and run `pnpm install`.
There is no lineage and no built-in acceptance command.

## Verify

```sh
pnpm verify      # build + typecheck + tests + restart e2e + HTTP smoke
pnpm test        # unit tests only; they run even when the build is broken
pnpm test:e2e    # launcher restart contract (temporary cell)
```

## Repository rules

- `packages/kernel` is a fork of `@agentic-kernel/core` 0.9.0; upstream is a
  donor, not a tracked base. See `packages/kernel/PROVENANCE.md` and ADR-0055.
- `dist/`, `data/`, `.softlet/` and `node_modules/` are ignored; no credential
  ever enters git.
- Decisions are recorded in `docs/adr/`.
