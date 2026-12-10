# ADR-0001：收编 agentic-kernel core 的源码

- 状态：已接受
- 日期：2026-12-07
- 相关：`packages/kernel/PROVENANCE.md`、ADR-0055（内核是 fork，不再保证字节一致）

## 背景

内核选型比较了 15 个候选。真正"只做内核、边界干净、Web 可跑、许可允许复制"的只有
`@agentic-kernel/core`：6,251 行源码、Apache-2.0、唯一运行时依赖 `@cfworker/json-schema`。
它的上游在 2026-07-12 之后没有再发布，0 star——同步价值接近零。

## 决定

把 `packages/core` 在提交 `0980daed` 的源码逐字节复制进仓库，改名 `@softlet/kernel`。
不建 `vendor/` 目录、不作为 npm 运行时依赖；上游若有修复，人工读 diff 后移植。

## 后果

- 正面：内核完全可改；没有上游同步与版本约束；许可义务清楚（LICENSE、NOTICE、修改声明）。
- 负面：没有社区背书与安全响应；Node 兼容与补丁自担；改名后与上游文档的词表需要人工对照。

## 备选

- npm 依赖：受上游发布形状限制，且它已停更。
- fork 上游仓库：历史、CI、changesets 都是噪音。
- 参考重写：6k 行内核重写成本高于收编。

## 复看条件

上游恢复活跃并有安全修复；或我们改动大到 `git diff 导入提交..HEAD` 不再可读。
