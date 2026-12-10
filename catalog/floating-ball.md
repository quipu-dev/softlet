---
description: 浮球在面板关闭时显示 agent 的工作与完成状态
---

# 浮球

入口：`packages/cell-host/ui/shell/FloatingBall.tsx`、`activity.ts`；状态由 `CellShell.tsx` 从回合状态推导。

- 回合运行中（`streaming` 或宿主 `running`）：浮球外圈转动、图标呼吸，面板关着也能看见。
- 回合在「对话」页可见时结束：不留标记；在别处或面板关闭时结束：右下角留一个绿点。
- 绿点一直留到用户打开「对话」页；之后新的回合重新从工作动效开始。
- 宿主的健康状态（重启、离线、界面过期）仍用右上角的状态点，两者互不遮挡。
- `prefers-reduced-motion` 下保留颜色与绿点，停掉转动和呼吸。

验证：`pnpm test -- activity`。

迁移注意：动效是 `::before` 与 `data-working`，绿点是真实节点；只搬 CSS 不搬 `CellShell` 的状态推导，浮球不会亮。
