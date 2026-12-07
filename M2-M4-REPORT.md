# M2–M4 报告：从"能长"到"敢用、能管、能搬"

- 日期：2026-12-07 01:30（GMT+8）
- 结论：**M2 / M3 / M4 完成**。悬浮球外壳、页面撤销、执行记录、CRUD、审批分级、多实例管理、实例格式 v1 与迁移、导出导入、并发锁全部落地。
- 验证：`pnpm verify` 331 个测试；真实 DeepSeek 又跑通一次；5 个 M1 时期的旧实例在启动时自动迁移并留了备份。

## 这一轮换掉了什么

| 层 | M1 时 | 现在 |
|---|---|---|
| 外壳 | 顶栏 + 左对话 + 右画布 | **画布全屏**；右下悬浮球（可拖、吸边、记位置）打开两页浮层：对话 / 快捷 |
| 导航 | 无 | hash 路由：`#/` 主页、`#/settings` 设置、`#/s/<id>` 软件 |
| 主页 | 无 | 实例卡片（标题、区块/表/行数、最近活动）、搜索、空状态示例、模型状态 |
| 设置 | 无 | 实例管理（打开/重命名/导出/删除/导入）、模型、数据与存储、外观、关于 |
| 记录 | 只有内核 state | 每实例 `sessions/<id>/session.v1.jsonl`，追加式 `{type,seq,time,data}`，刷新/重启后对话还在 |
| 历史 | 只有快照文件 | 历史抽屉 + 单步撤销/重做；快照带表结构 |
| 数据 | 增 + 读 | 增 / 改 / 软删除 / 分页；agent 也能查改删（删需强确认） |
| 多实例 | 目录隔离 | 格式 v1、迁移备份、导出导入 bundle、同实例并发锁 |

## 验收（实际输出）

```
pnpm verify
  Test Files  39 passed (39)
  Tests       331 passed (331)
  smoke ok    status=completed events=5
  ui:         200 text/html

pnpm e2e:live
  model: deepseek-flash (2 available)
  step 1: waiting_for_approval in 4897ms, 13 events
  step 2: completed, 31 events
  page: 5 blocks [form, table, stat, stat, chart]
  insert: 201 into pushups · rows: 1
  PASS

pnpm start（旧数据）
  instance live-...: format 0 -> 1 (backup: instances/.backups/...)
  ×5，之后 planner: deepseek deepseek-flash
```

## 关键设计决定（都写进代码而不是口头）

1. **记录格式照 DSH 的形状，但不压缩**：header + `{type,seq,time,data}` 追加流；用 `eventId` 去重，审批恢复时不会把同一事件写两遍。文件小、可直接 `less`。
2. **撤销是"移动版本"，不是"原子 patch"**：每次写入前快照整页 + 表结构；恢复本身也记一笔，所以恢复可以再撤。**表结构只记录、不回滚**（删列会丢数据），这是有意为之。
3. **删除是软删除**：`archived_at`，列表默认过滤，`includeArchived=true` 可查；界面上的"删"因此可解释为"可恢复"。
4. **审批按 sideEffectLevel 分级**：`apply_page_patch` / `update_row` 是 write，`delete_row` 是 destructive；destructive 的审批卡必须勾选"我确认这是一次删除"才能允许。
5. **同实例并发用锁拒绝**：`state/run.lock` 带 pid 与时间，10 分钟后或进程已死视为陈旧；第二个请求拿 409。
6. **实例格式 v1 在启动时迁移**：先整目录备份到 `.backups/`，再补 `sessions/`、`archived_at`、`formatVersion`。

## 没做 / 已知边界（比"完成了"更重要）

- **撤销是单步**：连按撤销不会一路退（会被设计成一次前进/后退），更深的回退走历史抽屉。多步撤销需要服务端游标，留给以后。
- **表结构不可回滚**：undo 只回页面。加过的列会留下。
- **删除的行没有"恢复"按钮**：软删除的数据只能通过 API `?includeArchived=true` 看到，界面还没做回收站。
- **主页缩略图是字形占位**：不是真实页面截图。
- **没有真实浏览器视觉验收**：仍是 jsdom 渲染 + HTTP 冒烟。版式、滚动、移动端都可能不好看。
- **快捷键没接**：设置里写的是"规划中"；⌘K / ⌘, 都还没绑定。
- **一个实例一个会话**：没有"新建会话"按钮，旧会话也不会被清理。
- **session 全量读取**：记录多了以后需要分页或懒加载。
- **图表仍在浏览器端聚合**，数据量大要下推 SQL。
- **审批确认是勾选框**，不是输入名称那种强确认。
- **导入只支持文件选择**，没有拖拽。

## 文件地图（新增部分）

```
packages/session/          header + 追加式执行记录（含 eventId 去重）
packages/store/
  instance.ts              实例目录、快照(含表结构)、恢复、重命名、回收站
  migrate.ts               格式 v1 迁移（先备份）
  bundle.ts                导出/导入（页面 + 行 + 会话）
  db.ts                    更新、软删除、分页、归档列
packages/host/src/runner.ts    会话写入、运行锁、审批风险
packages/host/src/tools.ts     读/改/删数据工具 + 页面工具
packages/web/src/
  hooks/useDock.ts         悬浮球：拖动、吸边、记忆
  routes/{Home,Settings,Software}.tsx
  components/{Overlay,ChatPane,QuickPane,ApprovalCard,HistoryDrawer}.tsx
  router.ts / theme.ts
```

## 下一步（M5 之前的自检）

1. 在真浏览器里走一遍：主页 → 新建 → 球 → 审批 → 改一行 → 删一行 → 撤销 → 历史 → 设置导出。
2. 决定要不要补"多步撤销"和"回收站"。
3. 真实模型跑一次数据类操作（"把昨天那条改成 120"），看它是否会先 `query_rows` 再 `update_row`。

## 后续变更

- 2026-12-07：审批门已取消（用户判断不了自己读不懂的变更，且每次写多一轮往返）。补偿是页面快照
  与软删除，细节见 `docs/adr/0012-remove-approval-gate.md`。
- 2026-12-07：撤销从单步升级为版本游标（ADR-0013，实例格式升到 v2）；行与实例的回收站补上了
  ADR-0012 留下的"恢复只有 API"缺口（ADR-0014）；真浏览器走查补做了，见 `tools/walkthrough.ts`。
