---
description: 改完源码用 apply 重建产物，revision 变化提示刷新
---

# apply

入口：`POST /api/apply`；工具 `apply`；`start.js --build-only` 是同一条构建路径。

- 构建串行排队；运行中的回合继续用旧产物，新产物由下一次启动加载。
- 页面不自动刷新，只在界面里提示「界面已更新」，由使用者点刷新。
- 没有文件监听：什么时候生效由 agent 决定。
- 构建失败时页面保持旧版本，错误作为工具结果回到模型上下文。

验证：`node start.js --build-only`。

迁移注意：只搬前端不搬构建排队，连续 apply 会互相踩产物。
