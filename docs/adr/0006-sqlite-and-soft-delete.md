# ADR-0006：node:sqlite + 加法式 DDL + 软删除

- 状态：已废弃（页面/实例模型已删，ADR-0029）
- 日期：2026-12-07
- 相关：`packages/store/src/db.ts`

## 背景

实例的数据表由 AI 在运行时长出来，表名与字段名不可预知；同时要能在 Node 与未来的桌面壳里
免编译地跑。

## 决定

用 Node 24 内置的 `node:sqlite`；建表与加列只做加法（`CREATE TABLE IF NOT EXISTS`、
`ALTER TABLE ADD COLUMN`），从不删列改类型；所有表带 `created_at` 与 `archived_at`，
删除是软删除，列表默认过滤。标识符必须匹配 `^[a-z][a-z0-9_]{0,31}$` 才能拼进 SQL。

## 后果

- 正面：零原生编译、聚合与分页下推 SQL；删错数据可查回。
- 负面：`node:sqlite` 仍是实验特性；没有迁移框架，迁移是手写步骤；软删除数据会累积。

## 备选

better-sqlite3（原生构建）、每实例 JSON + 索引（聚合要自己写）。

## 复看条件

Node 移除或改动 `node:sqlite`；或出现需要复杂结构迁移的场景。
