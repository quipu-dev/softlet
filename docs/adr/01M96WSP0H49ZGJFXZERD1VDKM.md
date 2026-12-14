# 执行细节是一份可重建的转录

- 状态：已接受
- 日期：2026-12-07
- 修订：2026-12-12（第 4 节第 3 条：结果正文由“按 JSON 格式化”改为按工具语义分段；JSON 降为折叠项）
- 相关：ADR-0SC8AC9P（会话 JSONL）、ADR-61S7TQKG（流式 SSE）、ADR-923PNTNW（流式草稿）

## 背景

"显示执行细节"打开后，对话里只有一个思考折叠块和一排工具小标签：没有工具参数、没有结果、
没有耗时，刷新后连思考都只剩一段。原因是宿主只把很小一部分内核事件写进 session，前端
再用一套和落盘无关的实时状态渲染。

参考实现（DSH）的做法是：session 记录每一个事实，界面只是这份记录的投影；实时与回放走
同一条投影路径；呈现分三层——回合折叠、行摘要、行正文。

## 决定

### 1. 记录即事实，宿主在事件发生时写入

回合内不再等结束后补记。内核事件到达时就追加记录：

| 记录 | 关键字段 |
|---|---|
| `turn/user` | `runId, text` |
| `turn/start` | `runId` |
| `assistant/partial` | `runId, step, text, thinking`（增量） |
| `tool/call` | `runId, step, actionId, toolName, arguments, risk, startedAt` |
| `tool/result` | `runId, step, actionId, toolName, success, error?, result?, resultPreview?, truncated?, resultBytes?, startedAt, completedAt, latencyMs?, meta?` |
| `assistant/message` | `runId, step, text`（最终回答） |
| `turn/usage` | `runId, input, output` |
| `turn/end` | `runId, status, error?` |

`step` 取自 `context_built` 的 `payload.step` 与 `reasoning_chunk` 的 `plannerStep`；工具事件
落在当前 step。`tool/result` 从 `observation_recorded` 取完整观测（结果、错误、起止时间、
latency）。结果超过 32KB 时只留 `resultPreview` 并把 `truncated` 置真。

`meta` 是工具自己产出的结构化摘要（页面标题/区块数、表与列数、行 id 与字段），供界面生
成"变更"一行，避免前端猜结果语义。

### 2. SSE 只推记录

`POST /messages/stream` 的帧只有三种：`record`（一条与落盘完全相同的记录）、`done`、
`error`。前端把收到的记录追加到当前会话记录里，用同一套投影渲染。因此实时看到的行与刷新
后重建的行结构一致，不再维护第二套 text/thinking/tool 状态。

`assistant/partial` 的增量落盘节流到 100ms，同时就是实时帧的节奏。

### 3. 前端按回合投影

`packages/web/src/transcript.ts` 是纯函数：`records → sections`，不依赖 React 或 Node。

- 按 `runId` 分回合；回合内按 `step` 分步。
- 每步的 thinking 增量合成一条"思考"行；text 增量合成一条"旁白"行。
- 含工具调用的步，其 text 是旁白；最终回答所在步的 text 被 `assistant/message` 取代。
- 工具行由 `tool/call` 建立、`tool/result` 按 `actionId` 合并，行序按首条记录 `seq`。
- 没有 `runId` 的记录（`history/checkout` 等）保留为独立提示。

### 4. 呈现三层

1. **回合级**：运行中的回合展开；完成后自动折回一行
   `已完成 · 12.4s · 3 步 · 5 个工具`，停止与失败同样折回。点开才看过程，回答始终在
   摘要行下方可见。
2. **行级**：思考行收起显示首行（流式中取最近完成段落首行）；工具行 =
   状态 + 动词 + `·` + 参数摘要 + 耗时。
3. **正文**：思考展开是全文；工具展开按工具语义分段——输入、输出、错误、元数据。原始
   JSON 只作为末尾的折叠项，不再是正文。每段限高并可滚动。

细节开关关闭时不渲染思考与工具行，但记录照常写；当前步的实时文字仍作为回答草稿显示。

### 5. 不做的事

不引入 DSH 的 slot 注册表、多语言资源、trajectory 视图、逐 token 流记录与逐工具卡片组件。
Softlet 只有六个工具，一个通用行加六个纯摘要函数足够。

## 后果

- 正面：细节在刷新后完全可重建；实时与回放同一套渲染；工具配对不再靠工具名猜。
- 呈现不再依赖 `preview` 的 JSON 形状；`preview` 仍是字符串，记录格式与模型上下文不变。
- 负面：session 更大（长回合约 25–40KB）；导出 bundle 会带上思考与工具结果；旧会话没有
  这些字段，直接删除即可（不提供迁移）。
- 复用：`/session?after=<seq>` 支持运行中增量拉取，轮询不必每次读全量。

## 备选

- 只扩展前端、不补记录：刷新后仍然没有细节。
- 保留独立 SSE 帧、前端自己拼装：两套状态容易漂移，实时与回放长得不一样。
- 把所有细节塞进 `assistant/message`：工具与步骤边界消失，无法折叠。
- 继续按 JSON 打印结果：转义后换行丢失、stdout/stderr 混在一起、长输出把过程行撑到上千
  行；否决。

## 复看条件

会话普遍超过几 MB、或需要把执行细节导出给他人看时，再考虑分段存储与懒加载。
