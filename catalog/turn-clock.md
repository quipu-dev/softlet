---
description: 回合运行中在过程行下方显示模型已工作时长，结束即消失
---

# turn clock

入口：`packages/cell-host/ui/components/Turn.tsx` 的 `RunningClock`；格式化在 `transcript.ts` 的 `formatElapsed`。

- 计时从用户消息的时间起算，包含首 token 之前的等待；起点由 `Turn.startedAt` 提供。
- 只在宿主确认本轮仍在运行（`streaming` 或 `running === true`）时出现；刷新页面不会给已完成回合补一段假计时。
- 计时器每秒更新自己，不带动整段 transcript 重渲染；结束时组件随回合卸载。
- 小于一分钟显示 `12s`，超过一分钟显示 `1m05s`，超过一小时显示 `1h01m05s`；整秒计数，不跳小数。
- 过程行折叠时提示仍在；`prefers-reduced-motion` 下圆点不闪。

验证：`pnpm test -- transcript`。

迁移注意：提示依赖 `startedAt` 的起点与 `working` 的确认信号；只搬组件不搬这两个来源，计时会缺失或从错误时刻开始。
