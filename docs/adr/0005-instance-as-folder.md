# ADR-0005：实例即文件夹，tenant 即实例 id

- 状态：已废弃（页面/实例模型已删，ADR-0029）
- 日期：2026-12-07
- 相关：`packages/store/src/instance.ts`

## 背景

"引擎只有一份，每个软件是一个本地文件夹"是这个产品的起点约束；多实例隔离不能靠约定。

## 决定

`instances/<id>/` 保存 `instance.json`、`app.json`、`data.sqlite`、`history/`、`sessions/`、`state/`。
内核的 `tenantId` 直接取实例 id；每个实例一个 `StateStore` 与一个 SQLite 文件；
scoped store 对跨实例访问抛 `InstanceScopeError`。

## 后果

- 正面：实例可整目录拷贝、删除即移入 `.trash`；隔离是结构性的而不是检查式的。
- 负面：跨实例检索刻意不做；实例多时主页汇总需要逐个打开目录。

## 备选

单库多租户、共享 StateStore。

## 复看条件

需要跨实例搜索、或单用户实例数达到数百。
