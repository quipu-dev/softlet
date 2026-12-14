# 内核是 fork，上游是 donor

- 状态：已接受
- 日期：2026-12-10
- 相关：ADR-5YTW36PZ、`packages/kernel/PROVENANCE.md`

## 背景

内核在 ADR-5YTW36PZ 里从 `@agentic-kernel/core` 0.9.0 逐字节收编，`PROVENANCE.md` 把
"与导入提交字节一致"当作维护事实，并提供 `pnpm upstream:diff` 做对照。

上游自 2026-07-12 之后没有再发布；本次确认它多半不会再修复。继续维护一个不会有人
消费的同步门，成本高于收益；同时 minimal 细胞要按自己的用例裁剪内核，字节一致会
挡住这件事。

## 决定

1. 不再保证 `packages/kernel/src` 与导入提交字节一致；内核是本仓库的自有源码。
2. 上游只作为 donor：需要时读它的源码或 diff，人工移植，不自动 merge。
3. 删除 `pnpm upstream:diff` 与 `tools/upstream-diff.sh`。
4. `packages/kernel/PROVENANCE.md` 保留导入记录，降为历史；`README.md` 不再声明
   字节一致。

## 后果

- 正面：minimal 可以按用例裁剪内核；不再维护一个没人消费的同步门；文档与事实一致。
- 负面：上游若有安全修复，需要人工发现与移植；没有自动对照工具。
- 负面：内核测试的覆盖要自己保证；裁剪时保留的测试必须能独立跑。

## 备选

- 继续跟踪上游：成本大于收益，且上游已停更。
- 恢复 vendor：与 ADR-5YTW36PZ 的"源码是实体"冲突。

## 复看条件

上游恢复发布并有需要跟进的安全修复；或有人需要自动对照上游。
