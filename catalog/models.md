---
description: 本机模型目录与默认值，cell 只放完整 pin
---

# models

入口：`packages/cell-host/src/machine.ts`、`models.ts`、`credentials.ts`；设置 tab 的模型页。

- 目录在 `<home>/.config/softlet/models.json`（服务与模型，无密钥）；默认在 `settings.json`。
- 解析顺序：代码默认（官方）← 机器默认 ← cell 的 `config.json.model`。
- 没有 `model` 就跟随机器默认；有就是 pin，必须是完整 profile（provider + baseURL + model，非官方还要 `apiKeyEnv`）。
- 密钥只按 `apiKeyEnv` 取，先环境变量再 `credentials.env`；指名后取不到就是缺失，不回落。

验证：`pnpm test -- models`。

迁移注意：不要把父代的 `config.json` 复制给子代；子代应跟随本机默认。
