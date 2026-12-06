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

## Fingerprint

Git object ids are the fingerprint: they prove byte identity without trusting a
checksum written by hand. From the import commit, each of these must equal the
upstream object id at `0980daed`:

| Path | Object id |
|---|---|
| `packages/kernel/src` (tree) | `655fedfaea92c64b4964819ccfb4022d575d7584` |
| `packages/kernel/README.md` | `9a62048b1ba5f9aad528614a1d7e5bc87b65aa4c` |
| `packages/kernel/LICENSE` | `1b7d1f281d93079c2e244d4f855eb97707b05eab` |
| `packages/kernel/NOTICE` | `7ac77484c9601e7568a98578dda475c0e3a83e43` |

Check the local side with:

```sh
git rev-parse <import-commit>:packages/kernel/src
```

and the upstream side in any checkout of the upstream repository:

```sh
git rev-parse 0980daed:packages/core/src
```

## What changed after the import

Only packaging, never kernel behaviour:

- package name `@agentic-kernel/core` -> `@softlet/kernel`, marked private;
- `scripts.test` dropped (the upstream script pointed at a monorepo root this
  repository does not have); tests run through the root `vitest.config.ts`;
- `tsconfig.json` extends this repository's base config and keeps the
  upstream `include` (tests are compiled with the package);
- this file added.

`src/` is byte-identical to the upstream tree at the import commit. Do not
"fix" it to look prettier: the diff against that commit is the record of what
this project changed.

## Comparing against upstream

`pnpm upstream:diff <ref>` fetches the given ref (default `HEAD`) and diffs its
`packages/core` against the imported tree. Nothing from upstream is kept in
`node_modules` at runtime.

## License

Apache-2.0. `LICENSE` and `NOTICE` are copies of the upstream repository files.
Files modified in this repository must carry a notice saying they were changed.
