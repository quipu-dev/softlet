---
description: 重启宿主加载新服务端代码，默认让当前回合在新进程里强制续跑
---

# restart

入口：工具 `restart`（`packages/cell-host/src/tools.ts`）；`POST /api/restart {resume?, session?, turnId?}`；启动器收到退出码 75 后重建并起下一代。

- `resume` 可选 `"auto"`（缺省）或 `"force"`。`force` 让这次重启打断的活动回合不占崩溃预算，按强制续跑计数，每回合最多 8 次；手动续跑不设上限。
- 强制是一次性的：意图写在 `.softlet/restart`，只对下一次启动有效；回合再被中断要重新声明。
- 不带 `session` / `turnId` 时覆盖请求瞬间所有活动回合；点名一个不在运行的回合返回 409，非法 `resume` 返回 400。
- 标记写失败时仍会重启，但响应 `durable: false` 且 `resume` 退化为 `"auto"`，不能声称强制已生效。
- 续跑通知会说明原因（请求重启 / 崩溃 / 用户停止 / 达到上限），并区分续写半截正文与继续回合。
- 停跑交接期间回合在日志里是 `interrupted`，界面保持过程块展开并显示等待续跑；旧进程报告无活动回合不算完成。新进程因次数上限或模型不可用而不续跑时写 `turn/abandon`，界面改为“未续跑”。

验证：`pnpm test -- turn restart resume-notice`。

迁移注意：只搬端点不搬标记与启动扫描，重启会被当成崩溃，强制续跑不会发生。
