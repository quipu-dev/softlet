---
description: 文本文件的读取、整文件写入与精确替换（read / write / edit），含图片准入与大小边界
---

# 文件工具

入口：`packages/cell-host/src/tools.ts` 的 `read`、`write`、`edit`；图片准入在
`packages/cell-host/src/attachments.ts`；模型每轮看到的用法在每个工具自带的 `prompt`（由 `blocks.ts`
渲染成 `tool_catalog` 块）。

- 路径相对 cell 根解析，绝对路径与 `../` 原样可达任何地方；没有路径沙箱，边界是 OS 权限。一个 cell
  可以直接读写另一个 cell 的源码。
- `read` 只读普通文本文件（UTF-8）和 PNG/JPEG/GIF/WebP 图片；目录用 `shell`；其他二进制文件不要
  `read`/`edit`，用 `shell`。`read` 与 `edit` 对非法 UTF-8 或含 NUL 的输入报 `not_text`；图片规范化后
  存入内容寻址附件（见 `catalog/attachments.md`）。
- `read` 支持 `offset`/`limit` 按行分页；单次行数、字节数与整文件上限见 `tools.ts` 的
  `MAX_READ_LINES`、`MAX_READ_BYTES`、`MAX_READ_INPUT`。结果里的续读提示给出下一段的 `offset`。
- `write` 整文件覆盖、自动创建父目录；`edit` 要求 `oldString` 非空、逐字匹配并恰好出现一次，不创建
  文件。两者的结果大小上限见 `MAX_WRITE`；删除、移动、改权限用 `shell`。
- 写入立即生效：没有候选、审批或回滚；改坏后用源码修复或 `git checkout -- <file>`，再 `apply`。

验证：`pnpm test tools`。

迁移注意：这三个工具、它们的 `prompt` 文案、`wiring/core.ts` 的接线与图片附件存储是一组；只搬
`tools.ts` 的函数会丢掉图片准入、截断提示与文案同步。`read`/`edit` 的文本边界依赖 `not_text` 检查。
