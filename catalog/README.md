# catalog

One file per capability. The front-matter `description` is the routing line; the body is read on demand.

- Update the file in the same commit as the code it describes.
- Different branches carry different catalogs; there is no central index.
- `ls catalog/` and `grep '^description:' catalog/*.md` are the list.
- To read another branch's entry: `git show <branch>:catalog/<name>.md`.
- No tool, no schema, no cross-branch pointer. If a capability is removed, remove its file in the same commit.
- To move a capability between trees, follow [docs/horizontal-migration.md](../docs/horizontal-migration.md).
