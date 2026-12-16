# catalog

一个能力一个文件。front-matter 的 `description` 是路由行；正文按需阅读。

- 与它描述的代码同一次提交更新。
- 不同分支携带不同的 catalog；没有中心索引。
- `ls catalog/` 与 `grep '^description:' catalog/*.md` 就是清单。
- 读另一个分支的条目：`git show <branch>:catalog/<name>.md`。
- 没有工具、没有 schema、没有跨分支指针。能力被删除时，同一次提交删掉它的文件。
- 在树之间搬能力，按 [docs/horizontal-migration.md](../docs/horizontal-migration.md) 走。
