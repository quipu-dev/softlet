# 删除生成回滚端点，保留快照只作调试

- 状态：已接受
- 日期：2026-12-25
- 相关：ADR-DNN72HSH（取消事务、检查闸门与自动回滚）、ADR-F7QBSPRV（用户端点重启进程）
- 推翻：ADR-CWAR2FFJ 第 8 条（回滚是一等操作），以及第 1 条中 `restartSuggested` 依赖保留旧代记录的计数口径

## 背景

ADR-CWAR2FFJ 把 `POST /api/rollback` 做成一等操作：把保留的旧快照重新硬链接成新序号生成再导入。
这条端点只在页面 API 里存在，没有 UI，没有调用者；它由可热替换的 host 生成提供服务，新生成把路由或
宿主弄坏时回滚端点同样不可达；构建、导入、自检和 `createHost` 中途失败本来就会保留旧生成。回滚也不改
`packages/` 与 `dist/`：成功回滚后，下一次 `apply` 仍会依据产物摘要把新代码换回来。README、`docs/cell.md`
与 ADR-DNN72HSH 原本就描述为没有回滚。

## 决定

1. 删除 `POST /api/rollback`、`rolledBackTo`、`BootApi.rollback` 与 `rollbackGeneration`；契约删掉该端点并铸新
   `CONTRACT_FORMAT`；工具说明、catalog、测试与文档同步删除。恢复路径是：修源码（必要时 `git checkout`）后
   `apply`；启动层改动、共享状态协议变化、原生依赖升级和 `agent.json#runtime.entry` 变化用
   `POST /api/restart`（它会重建并中断所有会话，不自动续跑）。
2. `KEEP_RETIRED` 保留，但只作为调试保留（最多 4 个 retired 快照）；不再承诺从它恢复。
3. `/api/generations` 的 `restartSuggested` 改为按进程累计加载的代数计（`shared.generation > 8`），不再数仍
   留在登记表里的旧代；否则在 `KEEP_RETIRED = 4` 下按顺序 `apply` 永远不会触发这个提示。旧代模块图仍在
   Node 里，重启仍是唯一的回收方式。

## 后果

- 正面：失去一个挂在待回滚代码上的恢复端点，接口与测试变少；文档与 ADR 对“没有回滚”的口径一致；失败恢复
  更明确地依赖源码修复和稳定启动层的重启。
- 负面：加载成功但运行行为错误的生成仍然没有 API 级快速切回；在修好源码或重启前继续使用旧生成是唯一
  路径。这是有意的：失败可见、可修。
- 保留窗口与 `/api/generations` 的调试视图还在；不应把它当成恢复入口。

## 备选

- 把回滚移到稳定启动层：能绕过坏 host，但要重新设计启动层里的快照恢复与释放，与“重启是唯一进程级恢复”
  的简单模型冲突。
- 保留端点并加 UI：端点可靠性问题仍在，且用户没有需求。
- 同时删掉保留窗口：把仅用于调试的 4 个快照也删掉；可以另做，但需要先让 `restartSuggested` 和
  `/api/generations` 不依赖保留记录。
