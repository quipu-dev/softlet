# ADR-0007：执行记录用追加式 JSONL

- 状态：已接受
- 日期：2026-12-07
- 相关：`packages/session/src/index.ts`、ADR-0053（header 的 `format` 取代 `version`）

## 背景

agent 的执行过程需要能回看：用户刷新页面后对话要还在，导出实例时要带上历史，调试时要能
回答"它到底做了什么"。参考的会话格式是"首行 header + `{type,seq,time,data}` 追加记录"。

## 决定

每个实例一个 `sessions/<id>/session.jsonl`：首行是 header（格式 id、id、实例、创建时间）；历史目录里的 `session.v1.jsonl` 原样读取，不改名。
之后是追加记录（`turn/user`、`tool/call`、`tool/result`、`assistant/message`、`turn/end` 等）。
流式回合还会追加 `assistant/partial` 草稿快照（累积全文，见 ADR-0017）。
不压缩；记录带 `eventId`，来自内核事件的记录按 id 去重，审批恢复不会重复写。

## 后果

- 正面：纯文本可读、可直接导出、刷新与重启后对话可恢复。
- 负面：全量读取，记录多了要分页；一个实例只有一个当前会话；没有保留策略。

## 备选

zstd 分帧（参考实现的压缩做法，复杂度高）、数据库表（不可直接读）。

## 复看条件

单会话超过几 MB，或需要多会话/分享某一次执行。
