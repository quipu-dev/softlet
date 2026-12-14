# @softlet/kernel

这个细胞自己的 agent 运行时：`plan → authorize → execute → observe` 的循环，加上
它的状态、日志、工具执行与事件出口。它是本仓库的源码，不是上游的镜像。

## 形状

```ts
import { BasicPolicy, createAgentEngine, NoopMemory } from "@softlet/kernel";

const engine = createAgentEngine({
  planner,                       // 每次规划产出 tool_call 或 final_answer
  policy: new BasicPolicy({ maxSteps, allowedTools }),
  memory: new NoopMemory(),      // 这个细胞不带长期记忆
  toolRegistry,                  // 工具定义、schema 校验、并发调度
  contextLimit                   // 送给 planner 的最近条目数
});
const result = await engine.run({ agent, task, host, observer });
```

## 留了什么

- `contracts.ts`：状态、消息、动作、观察、事件的形状。`Action` 只有 `tool_call` 与
  `final_answer` 两个成员——planner 不产出的动作，内核里也没有对应的分支。
- `runtime.ts`：引擎。一个规划轮 = 规划 → 策略 → 执行 → 记录；`defaultMaxIterations`
  是最后一道保险丝。
- `policy.ts`：`BasicPolicy`——允许的工具列表、步数/失败上限、重复失败检测。
- `tools.ts`：`ToolRegistry` / `ToolExecutor` / `ToolScheduler`，含 schema 校验与
  并发安全的批次执行。
- `state.ts`：`InMemoryStateStore`，状态与执行日志都只在进程内。
- `context.ts`：把状态压成 planner 看到的那一份上下文。
- `memory.ts` / `observer.ts` / `planner.ts` / `ids.ts` / `errors.ts`：接缝与类型。

## 刻意没有的

审批流、能力注册表、委派、自调度、目标栈、上下文压缩、记忆治理、反思循环、
执行日志回放、schema 迁移、会话链、权限分级、内建假 planner。裁剪理由与代价见
[ADR-SSF2QWMF](../../docs/adr/01M9PB6000SNFVFPTMSSF2QWMF.md)；上游来源见 `PROVENANCE.md`。

## 许可

Apache-2.0。`LICENSE` 与 `NOTICE` 是上游仓库文件的副本；本仓库改过的文件按
`NOTICE` 的要求说明改动。
