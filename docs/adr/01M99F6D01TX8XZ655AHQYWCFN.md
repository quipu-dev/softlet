# 模型 profile 存在 agent.json

- 状态：已取代（ADR-N01YJ4RX）
- 日期：2026-12-08
- 相关：ADR-RAKBQSC0（模型 profile）、ADR-Y76VCBKG（一个源码根）

## 背景

ADR-RAKBQSC0 把模型 profile 放在 `<home>/.config/softlet/settings.json`，让密钥与 profile 分离。
后来的 cell 重构让 `agent.json` 已经是清单与模型配置的入口；设置页却只能读、不能写，
换模型要改文件并重启。一个文件夹就是一个软件，profile 放在文件夹外会让复制 cell 丢配置。

## 决定

1. `agent.json` 的 `model` 对象是模型 profile 的唯一权威，字段为
   `provider / baseURL / model / reasoning / temperature / maxOutputTokens`。
2. 设置页通过 `PUT /api/model` 校验并原子写回 `agent.json`；写完后下一轮对话生效。
3. `POST /api/model/test` 只请求 `/models` 测连接，不写配置。
4. 密钥仍然只来自 `DEEPSEEK_API_KEY` 或 `<home>/.config/softlet/credentials.env`，不进入文件夹。
5. 运行中的回合使用启动时的 profile 快照；保存不打断当前回合。

## 后果

- 正面：复制 cell 会复制模型选择；没有第二个配置源。
- 正面：模型、思考开关和采样参数都能在界面里改，不需要重启。
- 负面：改模型会修改 tracked 的 `agent.json`，产生 git diff。
- 负面：外部同时编辑 `agent.json` 时，最后一次写入获胜；没有并发锁。

## 备选

- 继续用外部 `settings.json`：不修改仓库，但复制 cell 会丢配置，且与 ADR-Y76VCBKG 的一个源码根不一致。
- 存在 `data/` 或 `.softlet/`：两者都可清空，不适合作为长期身份。

## 复看条件

出现按机器覆盖模型、或需要在多个 cell 之间共享 profile 的需求。
