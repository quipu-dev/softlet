# Softlet

Self-growing software: the engine is one, every software instance is a local
folder, and features grow at runtime through conversation.

This repository currently contains the M0 skeleton:

```
apps/host/          local service: /health, POST /runs (in-memory state)
packages/kernel/    agent runtime kernel, absorbed from @agentic-kernel/core
packages/planner/   Planner implementation (M0: scripted final_answer)
packages/store/     instance-scoped StateStore (M0: in-memory)
tests/e2e/          kernel-level end-to-end checks
tools/              smoke run and upstream diff helpers
```

## Commands

```sh
pnpm install
pnpm verify          # build + typecheck + tests + HTTP smoke
pnpm dev             # build, then serve on 127.0.0.1 (PORT overrides)
```

`POST /runs` takes `{"input": "..."}` and returns the terminal state plus the
event trail. There is no UI, no database and no model call yet: M0 exists to
prove the kernel boundary compiles, runs and can be tested here.

## Kernel

`packages/kernel` is a copy of `@agentic-kernel/core` 0.9.0 at commit
`0980daed`, not a dependency. See `packages/kernel/PROVENANCE.md` for the
fingerprint, the license obligations and how to diff against upstream.
