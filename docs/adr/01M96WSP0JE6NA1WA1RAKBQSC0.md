# 模型配置是一份可复制的 profile

- 状态：已取代（由 ADR-AHQYWCFN 取代）
- 日期：2026-12-07
- 相关：ADR-97PGZPDK（本地宿主）、ADR-61S7TQKG（流式）、ADR-ERD1VDKM（执行转录）

## 背景

旧宿主启动时读一次 `credentials.env`，planner 构造一次，设置页只能看不能改。模型、思考开关、
temperature 都没有入口，换模型要重启，cell 模板也没有可复制的配置层。

## 决定

1. **两文件分离**：`<home>/.config/softlet/settings.json`（0600）存 `ModelProfile`；密钥仍只存
   `credentials.env`（0600）或环境变量。设置页不回读密钥，只显示"已配置/来源"。
2. **profile 是权威**：`provider / baseURL / model / reasoning / temperature / maxOutputTokens`。
   一旦 settings.json 存在，模型与地址以它为准；环境变量只在没有设置文件时提供旧默认值。
3. **reasoning 三态**：`auto` 不传 provider 参数；`on/off` 映射为
   `providerOptions.deepseek.thinking.type = enabled|disabled`。
4. **运行时重建**：保存后重建 planner、清空 runner 缓存；下一轮对话生效，不重启进程。正在
   跑的回合继续用旧 planner 到结束。
5. **连通性单独测**：`POST /api/settings/model/test` 用当前密钥请求 `/models`，返回模型列表与
   延迟，不改配置。保存本身不依赖网络。
6. **缺省可用**：没有密钥时仍是脚本 planner；profile 可以保存，等密钥就绪后重启接管。

## 后果

- 正面：模型与思考开关可在界面里改；设置文件可随 cell 模板复制；密钥不进入浏览器。
- 负面：settings.json 一旦写入就遮蔽环境变量里的 model/baseURL；设置文件损坏时退回默认并
  在设置页给出警告；改配置会清空 runner 缓存（会话在磁盘，成本是一次重读）。

## 备选

- 继续用环境变量：无法从界面改，且每个 cell 都要各自写 env。
- 把密钥也写进 settings.json：违反"密钥只在一处、0600、不回读"。
- 在浏览器里持有密钥：ADR-97PGZPDK 已否决。

## 复看条件

出现第二个 provider，或需要按 cell 覆盖模型时。
