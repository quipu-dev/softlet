---
description: 图片附件内容寻址存储，规范化后进入上下文
---

# attachments

入口：`packages/cell-host/src/attachments.ts`；字节在 `data/attachments/v1/<sha256>`。

- 准入时规范化：EXIF 旋转、长边 ≤2048、剥元数据、编码为无损 WebP（超预算退有损）。
- 源文件 ≤50 MiB、≤6400 万像素；内容寻址、只写一次、永不改写。
- 工具结果只带引用；页面用 `/api/attachment/<id>` 画；模型请求装配时拿同一串字节。
- 纯文本路由收到稳定占位文本；历史仍保留引用。

验证：`pnpm test -- attachments`。

迁移注意：`data/` 不进 git；换 cell 时附件不会自动跟过去，引用会指向空。
