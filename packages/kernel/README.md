# @agentic-kernel/core

The microkernel — a minimal, governed `plan → authorize → execute → observe` loop with pluggable seams (planner, policy, tools, memory, state, observer). Ships in-memory reference implementations plus the immutable execution-log and replay model. Bounded autonomy (iteration ceiling, stall→reflect) is built in.

Part of **[Agentic Kernel](https://agentic-kernel.github.io/agentic-kernel-docs/)** — a microkernel agent runtime, feature-paired across TypeScript and Python.

## Install

```bash
npm install @agentic-kernel/core
```

## Usage

```ts
import { createAgentEngine, BasicPolicy, ToolRegistry } from "@agentic-kernel/core";

const engine = createAgentEngine({
  planner,
  policy: new BasicPolicy({ maxSteps: 8, allowedTools: [] })
});
const result = await engine.run({ agent, task, host });
```

See the [documentation site](https://agentic-kernel.github.io/agentic-kernel-docs/) for guides and the full API.

## License

Apache-2.0
