---
description: 按回合统计 token 与费用，浮层显示累计用量
---

# usage

入口：`packages/cell-host/ui/usage.ts`、`packages/cell-host/ui/shell/UsageBar.tsx`；桶由内核保留（ADR-0037）。

- 每轮把 provider 返回的用量累加；页面在浮层显示本轮与累计。
- 没有声明 `contextWindow` 时不给占用率；不按年龄裁剪历史。
- 用量是观测，不是配额；预算与熔断属于成本边界，不是判官。

验证：`pnpm test -- usage`。

迁移注意：内核的 usage 桶可以原样保留；删掉 UI 不会影响对话，只影响可见性。
