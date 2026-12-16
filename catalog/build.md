---
description: node start.js 是唯一入口：依赖检查、按需重建、执行入口
---

# build

入口：`start.js`；`pnpm build` 就是 `node start.js --build-only`。

- 依赖缺失时明确报错并指出 `pnpm install`；不自动安装、不联网。
- 构建输入（源文件集合、内容/时间戳、根 tsconfig 等）变化或产物缺失时，按包拓扑重建；构建失败进 `.softlet/run.log`。
- 没有 `build` 脚本的源码包（shell）不生成独立产物，`node_modules/@softlet/shell` 留在源码链接。
- 入口退出时启动器跟着退出；更新由入口内 `apply` 热替换完成，不再有退出码 75 的重启循环。
- 运行痕迹在 `.softlet/run.json` 与 `run.log`；同一 cell 的第二个实例拒绝启动。

验证：`pnpm build`。

迁移注意：构建只认各包自己的 `build` 脚本与 `OUT_DIR`，不要引入启动器不认识的构建器。
