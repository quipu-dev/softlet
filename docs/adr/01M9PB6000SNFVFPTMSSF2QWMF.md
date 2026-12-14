# 内核按细胞的用例裁剪

- 状态：已接受
- 日期：2026-12-13
- 相关：ADR-5YTW36PZ、ADR-JJKD3XG0、`packages/kernel/`

## 背景

ADR-JJKD3XG0 已经确定内核是这个仓库的自有源码，上游只作 donor，允许按用例裁剪。
但 `packages/kernel/src` 一直保持收编时的形状：`Action` 有 12 个成员，引擎里挂着
审批、委派、自调度、目标栈、上下文压缩、记忆治理、反思、运行预算七八条接缝。

这个细胞只用了其中一条很窄的路：`createDeepSeekConversationPlanner` 只产出 `tool_call`
和 `final_answer`；`runner.ts` 只往引擎里传 planner / policy / stateStore /
toolRegistry / memory / contextLimit。其余接缝一条也没接线，对应的实现类却还在，
读代码时无法分辨「没有接线」和「还没实现」。

## 决定

按这个细胞的实际用例裁剪，做到「源码里没有走不到的路」：

1. **`Action` 只留 `tool_call` 和 `final_answer`。** `thought` 与 `stop` 一起删掉：
   这里的 planner 不产出它们，界面也不显示它们（`runner.ts` 的 `action_selected`
   只认 `tool_call`）。模型停止由 abortSignal 与策略的 `decision:"stop"` 触达，
   两者都走 `#stopState`，与 `stop` 动作无关。
2. **删掉整块未接线的机制**：审批（`approval.ts`）、能力注册表（`capabilities.ts`）、
   委派（`delegation.ts`）、目标栈（`goals.ts`）、执行日志回放（`replay.ts`）、
   schema 迁移（`migrate.ts`）、会话链（`session.ts`）。
3. **只留一条实现**：`BasicPolicy`（policy）、`NoopMemory`（memory）、`Observer` 类型
   加 `NoopObserver`（observer）。`PermissionPolicy`、`PolicyPipeline`、
   `createTieredPolicy`、`InMemoryMemory`、`EmbeddingMemory`、`ContextCompactor`、
   `SessionMemoryExtractor`、`InMemoryApprovalStore`、`InMemoryCapabilityRegistry`、
   `StreamingObserver`、`CompositeObserver`、`InMemoryObserver`、`ConsoleObserver`、
   `FakePlanner`、`RuleBasedPlanner` 全部删除。
4. **`RunBudget` 删除**，只留 `defaultMaxIterations` 这一道保险丝（超出即
   `budget_exhausted:iterations` 停止），`denyBehavior`、`reconcileDanglingToolCalls`
   两个开关按它们的默认行为固定下来，不再可配。
5. **`runStream` 删除**：没有人调它，它拖着的流式 observer 也就一起走了。

保留的接缝面：`run / step / resume / stop`、`StateStore` 的日志读写、工具执行的
schema 校验与并发调度。它们小、被测试覆盖，也是内核可读性的一部分。

## 后果

- 正面：`packages/kernel/src` 从 6343 行降到约 3100 行；测试从 9854 行降到约 4000 行。
  `Action` 的宽度与 planner 的实际能力一致，改内核时不再需要判断分支是否可达。
- 正面：`InMemoryStateStore` 不落盘，`data/` 里没有内核日志，所以收缩 `AgentState`
  / `ExecutionLogEntry` 的形状**没有数据迁移负担**。
- 负面：与上游的 diff 变得很大，将来移植上游修复只能人工读 diff（ADR-JJKD3XG0 已接受
  这个代价，这次把它兑现了）。
- 负面：要恢复「先想再动手」「模型自停」这类语义，得同时改 planner 与界面，
  不是打开一个开关；`Action` 需要重新长出对应成员。
- 中性：没有新增能力，`catalog/` 不变；对用户的行为不变。

## 复看条件

出现需要 `thought`/`stop`/委派/审批的真实用例；或要把内核抽出去给别的细胞复用。
