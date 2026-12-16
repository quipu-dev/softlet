---
description: 按模型调用累计 token、缓存与上下文占用，浮层底栏显示会话用量
---

# usage

入口：`packages/shell/src/usage.ts`、`packages/shell/src/UsageBar.tsx`；桶由内核保留（ADR-JXRYZZRX）。

- 每个模型调用写一条 `usage` 记录（provider 未报告时标记 `estimated`）；页面按会话把所有调用累加。
- 浮层底栏显示最新请求的上下文占用、缓存命中率与会话总用量；明细展开分别为会话用量、未缓存输入、缓存命中读取、缓存写入、输出（含思考）、模型调用次数与估算次数。
- 没有声明 `contextWindow` 时不给占用率，只显示最新请求的 token 数；不按年龄裁剪历史。
- 用量是观测，不是配额，不计算费用；预算与熔断属于成本边界，不是判官。

验证：`pnpm test usage`。

迁移注意：内核的 usage 桶可以原样保留；删掉 UI 不会影响对话，只影响可见性。
