# Provenance

`src/` is original to this repository. `test/contract/` is copied from
`@agentic-kernel/conformance` 0.9.0:

| | |
|---|---|
| Upstream | `https://github.com/agentic-kernel/agentic-kernel` |
| Upstream package | `@agentic-kernel/conformance` 0.9.0 (`packages/conformance`) |
| Commit | `0980daed624a291af22a0da1a4396b9ee34e32ad` |
| Imported | 2026-12-07 |
| Copied files | `test/contract/state-store-contract.ts` (`628ce4ae2a2250ed6614fca763a5f5ef21049c00`) and `test/contract/fixtures.ts` (`3dc853096c50592ccc90642018a67db43c4b7b69`) |
| Modifications | import specifier `@agentic-kernel/core` -> `@softlet/kernel`; a provenance header added to each file; assertions unchanged |

The contract is copied rather than installed because it is a test suite, not a
runtime dependency: installing it would pull `@agentic-kernel/core` back into
`node_modules` and invite version skew with the absorbed kernel in
`packages/kernel`.

Apache-2.0 obligations: `LICENSE` and `NOTICE` sit next to this file, and both
copied files carry a notice that they were modified.
