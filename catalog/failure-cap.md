---
description: 失败次数上限（max_failures_reached）可在设置项里调整或关闭
---

# failure-cap

入口：`packages/cell-host/src/config.ts`（`maxFailures`）、`packages/cell-host/src/runner.ts`（`BasicPolicy`）、`packages/shell/src/SettingsPane.tsx`（宿主段「失败上限」）。

- `config.json` 的 `maxFailures` 是正整数或 `"off"`；缺省为 `4`。
- `"off"` 时不向 `BasicPolicy` 传 `maxFailures`，回合不会因失败次数以 `max_failures_reached` 停止。
- 设置页的宿主段可以切换开启/关闭并填写次数；`PUT /api/max-failures` 写回 `config.json` 并重建 runner，下一轮生效。
- `GET /api/config` 返回当前生效值（数字或 `"off"`）。

验证：`pnpm test config policy contract`。
