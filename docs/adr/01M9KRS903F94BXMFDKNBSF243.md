# 机器级项目指令

- 状态：已接受（部分被 ADR-77ZHF4WP、ADR-AR9DRZFD 取代：机器级约定的拼装位置改到 `project_instructions` 块；“通用在前、各自 40k 上限”不变）
- 日期：2026-12-12
- 相关：ADR-GYFSASF8（系统提示词按会话冻结）、ADR-75YGPVDZ（机器模型目录）

## 背景

cell 的 `AGENTS.md` 是每个细胞自己的房子规矩。有些约定对所有细胞都成立（路径习惯、提交风格、
这台机器的工具环境），复制进每个 cell 就会各自漂移。`<home>/.config/softlet` 已经是机器级资源
目录（`models.json`、`settings.json`、`credentials.env`），共享约定放在同一层符合现有分层。

## 决定

1. 拼装系统提示词时读取两处：`<home>/.config/softlet/AGENTS.md` 与 cell 根目录的 `AGENTS.md`。
2. 前者渲染成 `machine` 段（内层标签 `<machine_instructions path="…">`），后者仍是 `project`
   段；`machine` 在前、`project` 在后，通用约定先出现，cell 自己的约定是后一句。
3. 两处独立读取，各自上限 40k 字符；文件不存在时整段省略，不影响另一方。
4. 冻结、stale 与重载语义不变（ADR-GYFSASF8）：机器级文件的改动也只在新会话或显式
   `POST /api/system/reload` 后生效；`/api/config.system.stale` 同时覆盖两份文件。

## 后果

- 正面：共享约定只维护一份，所有 cell 的新会话自动带上。
- 正面：提示词里带文件路径，读者能分清机器级与 cell 级约定。
- 负面：机器级文件写坏会影响所有 cell 的下一个会话；提示词变长，冻结快照也会把这份文本写进
  每个会话日志（另算 40k 上限）。
- 负面：运行时提示词与会话记录里出现机器配置目录的绝对路径；它不进源码，也不参与版本控制。

## 备选

- 让 `cell:new` 把共享内容复制进每个 cell：复制即分叉，之后必然漂移。
- 环境变量传入文件路径：不可发现，且每个 cell 的启动环境都要配。
- 构建时把两份文件拼进产物：改动要重建，和“会话开始时冻结”不一致。

## 复看条件

需要给单个 cell 关闭机器级约定，或机器级文件大到需要按需分段加载。
