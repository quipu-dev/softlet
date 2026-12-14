# 模型默认是本机资源，cell 只放 pin

- 状态：已接受（第 8 条被 ADR-AR9DRZFD 取代）
- 日期：2026-12-10
- 相关：ADR-N01YJ4RX（端口与模型是本地配置）、ADR-DSX5WM23（创建只复制声明）、ADR-RAKBQSC0（profile 与密钥分离）、ADR-AHQYWCFN（模型 profile 曾在 manifest）

## 背景

ADR-N01YJ4RX 把模型选择放进 cell 根目录的 `config.json`，并让 `cell:new` 不复制它。这个决定让工作树
干净、子代不继承父代机器设置，但也意味着**每个新 cell 首启都会回落到代码默认的官方端点**。当
操作者有一份额度充足的 OpenAI 兼容端点、又不想消耗官方额度时，这个默认正好是反的：子代越多，
越容易静默花错钱。只加一个“从环境变量读 key”的选项解决不了它——子代的 profile 仍然是官方地址。

同时，`.pi` 已经有一份 `models.json` + `settings.json` 的分层：服务目录与默认选择分开，密钥在
别处。Softlet 应当采用同样的形状，而不是再造一个只有端点列表的私有格式。

## 决定

1. **三层解析**：代码默认（官方）← 机器默认（`<home>/.config/softlet/settings.json`）← cell 的
   `config.json.model`。cell 没有 `model` 就跟随机器默认；有就是完整 pin。
2. **机器目录**：`<home>/.config/softlet/models.json` 存 `providers.*` 的 `baseURL`、`apiKeyEnv` 和
   `models` 元数据；`settings.json` 存 `defaultProvider` / `defaultModel` / `defaultThinkingLevel`。
   两者都不含密钥。
3. **密钥按名字**：`ModelProfile.apiKeyEnv` 只存变量名；解析顺序是进程环境 → `credentials.env`。
   指名后取不到就是缺失，**不回落**到 `DEEPSEEK_API_KEY`。只有官方端点且未写 `apiKeyEnv` 时才用
   旧变量。
4. **provider 是目录 id**：`ModelProfile.provider` 从“适配器枚举”改为 `models.json` 的 key
   （如 `tencent-tokenhub`）。线上适配器仍只有 DeepSeek 一个；`provider` 不再参与选择 SDK。这样
   `settings.defaultProvider`、`config.json.model.provider`、`models.json.providers` 三处同名。
5. **完整 pin**：`config.json.model` 必须带 `baseURL` 和 `model`（非官方还要 `apiKeyEnv`）。半截的
   profile 视为错误，不拿机器默认或代码默认去补，避免拼出“官方地址 + 别的 key”这种路由。
6. **fail closed**：机器默认存在但 provider/model 找不到、目录损坏、pin 不完整时，profile 报错、
   聊天禁用，`/health` 与 `/api/config` 返回原因；**不静默回落到官方**。配置文件缺失才是“没有
   默认”，走代码默认。
7. **思考强度**：`defaultThinkingLevel` 映射为 `reasoning` + `reasoningEffort`（`low/medium/high/max`）；
   `off` 关闭，`auto` 不传。模型声明 `reasoning: false` 时忽略强度。
8. **切换手势**：设置页按 `models.json` 列 provider/model；保存写 cell pin；`DELETE /api/model` 恢复
   跟随；`PUT /api/defaults` 写机器默认（只写三个字段，保留未知字段，原子写）。`/api/model/test`
   用请求里的 profile 解析密钥；端点不返回模型列表（tokenhub 的 `/models` 为空）仍算连通。
9. **测试隔离**：`SOFTLET_CONFIG_HOME` 覆盖机器目录；`smoke`、`probe`、`cell-check`、`cell-detach`
   与 e2e 都指向空的/夹具目录，避免读到操作者真实的 tokenhub 配置和密钥。

## 后果

- 正面：新 cell 没有 `config.json.model` 时自动走机器默认；`cell:new` 不需要额外参数，也不需要
  agent 记得改配置。
- 正面：官方额度只在显式 pin 或删除机器默认时才会被使用；缺 key / 坏默认都不会“帮忙”回落到官方。
- 正面：模型目录、默认、pin 三份职责分开；复制 cell 仍只带软件，不带别人的机器设置。
- 正面：密钥只在一处；profile 与 UI 只出现变量名。
- 负面：机器默认是文件夹外的全局状态；改了它，所有未 pin 的 cell 下次启动都变。这是 D2 的选择。
- 负面：`settings.json` 坏一个字段会让所有未 pin 的 cell 不能聊天，需要读 `/health.error` 修。
- 负面：设置页写 `<home>/.config/softlet/settings.json` 是新的写边界；`cell-detach` 的 `HOME`
  被改到副本内，必须同时覆盖 `SOFTLET_CONFIG_HOME`。
- 负面：与 `.pi` 的 `models.json` 是两份，字段名和密钥表示不同（`apiKeyEnv` vs `apiKey`），需要
  手工同步；不 symlink，避免把 inline 密钥带进 softlet。
- 负面：tokenhub 的 `/models` 返回空，模型发现只能靠 `models.json`；新增模型要手写一条。

## 备选

- **只加 `apiKeyEnv`**：解决 key 选择，不解决子代默认；每个子代仍可能落在官方端点。放弃。
- **`cell:new` 种 `config.json`**：只在“通过这个手势创建且记得加参数”时成立；手工复制、子代再
  开子代、已存在的 cell 都会漏。放弃。
- **把机器默认写进 `agent.json`**：会随 git 复制，泄漏本机路由，违反 ADR-N01YJ4RX。放弃。
- **直接读 `.pi/agent/models.json`**：耦合两个系统，且那份文件含 inline `apiKey`，违反 D3 与密钥
  只在一处的边界。放弃，只参考结构。
- **坏默认回落到官方**：行为更“稳”，但正好是这次要避免的静默花钱。放弃。

## 复看条件

出现第二个 wire adapter（不再是 DeepSeek 兼容），或需要按项目/按用户而不是按机器共享模型目录时。
