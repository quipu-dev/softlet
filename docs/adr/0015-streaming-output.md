# ADR-0015：流式输出走 SSE，planner 改原生工具调用

- 状态：已接受
- 日期：2026-12-07
- 相关：ADR-0004（全量替换）、`packages/planner`、`apps/host/src/server.ts`

## 背景

对话界面在模型返回前一个字都不显示，用户看到的是"卡死"。原因有三层：planner 用
`generateText` 等完整响应；host 用一次性的 `engine.run` 返回 JSON；前端只在结束时 `setState`。

更根本的是协议：当时用 `emit_action` 强制模型只输出一段 JSON，模型没有"给用户看的正文"，
流式无从谈起。

## 决定

1. **planner 改原生工具调用**：`streamText` 直接挂内核的六个工具，模型的正文通过 `onChunk`
   实时转成内核的 `reasoning_chunk` 事件；工具调用照旧交给内核执行、校验、记日志。
2. **传输用 SSE over POST**：`POST /messages/stream` 返回 `text/event-stream`，帧类型
   `start / text / thinking / tool / done / error`；旧的一次性 `/messages` 保留，作为回退与脚本入口。
3. **默认只显示正文**：思考与工具细节放进"显示执行细节"开关（ADR-0012 的"隐藏细节"延续）。
4. **中断语义**：只有"停止"按钮 abort；关闭面板不中断。`AbortSignal` 经
   `AsyncLocalStorage` 传进 planner，模型调用与工具循环一起停。

## 后果

- 正面：首字延迟从"整轮结束"降到约 1.3s（首段思考 0.2s）；工具生命周期可见；停止能真正省钱。
- 负面：增量不落盘，刷新会丢掉半截回复（session 只存最终消息）；SSE 需要处理代理缓冲；
  planner 依赖 `node:async_hooks`，只能跑在宿主进程。

## 备选

WebSocket（更重，本机不需要双向）；在 UI 上假打字（骗不过工具调用间隔）；保留 emit_action
（只能流最终那一段，达不到"像 dsh"）。

## 复看条件

需要多客户端同步同一条流、或要把增量写进 session 做中途恢复时。
