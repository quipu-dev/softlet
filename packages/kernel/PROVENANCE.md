# Provenance

This package is a copy of `@agentic-kernel/core` 0.9.0, absorbed into this
repository as first-class source rather than vendored as a dependency.

| | |
|---|---|
| Upstream | `https://github.com/agentic-kernel/agentic-kernel` |
| Upstream package | `@agentic-kernel/core` 0.9.0 (`packages/core`) |
| Commit | `0980daed624a291af22a0da1a4396b9ee34e32ad` |
| Commit date | 2026-07-12 |
| Imported | 2026-12-07 |
| Import commit | the commit whose message starts with `chore(kernel): import @agentic-kernel/core` |
| Imported files | `packages/core/src/**`, `packages/core/README.md`, repository `LICENSE`, repository `NOTICE` |

## Import fingerprint (historical)

These object ids record the tree at the import commit. They are history, not a
live invariant: the kernel is a fork and may diverge (ADR-JJKD3XG0). To inspect the
import, check out the import commit and compare.

| Path | Object id |
|---|---|
| `packages/kernel/src` (tree) | `655fedfaea92c64b4964819ccfb4022d575d7584` |
| `packages/kernel/README.md` | `9a62048b1ba5f9aad528614a1d7e5bc87b65aa4c` |
| `packages/kernel/LICENSE` | `1b7d1f281d93079c2e244d4f855eb97707b05eab` |
| `packages/kernel/NOTICE` | `7ac77484c9601e7568a98578dda475c0e3a83e43` |

## What changed after the import

At import time, only packaging changed, never kernel behaviour:

- package name `@agentic-kernel/core` -> `@softlet/kernel`, marked private;
- `scripts.test` dropped (the upstream script pointed at a monorepo root this
  repository does not have); tests run through the root `vitest.config.ts`;
- `tsconfig.json` extends this repository's base config and keeps the
  upstream `include` (tests are compiled with the package);
- this file added.

`src/` was byte-identical to the upstream tree at the import commit. It is now
a fork: changes are allowed, and the diff against the import commit is the
record of what this project changed.

The largest change so far is a trim (ADR-SSF2QWMF): the action set is down to
`tool_call` and `final_answer`, and the approval, delegation, scheduling, goal,
compaction, memory-governance, reflection, replay, session, migration and
capability-registry machinery is gone, along with its tests. `src/` went from
6343 to ~3100 lines. Upstream remains a donor only; porting a fix from it now
means reading its diff by hand.

## Upstream

Upstream is a donor. There is no sync tool and no tracked upstream ref. If a
fix is needed, read the upstream source or diff and port it by hand (ADR-JJKD3XG0).
Nothing from upstream is kept in `node_modules` at runtime.

## License

Apache-2.0. `LICENSE` and `NOTICE` are copies of the upstream repository files.
Files modified in this repository must carry a notice saying they were changed.
