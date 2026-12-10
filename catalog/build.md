---
description: node start.js 是唯一入口：依赖检查、按需重建、执行入口
---

# build

入口：`start.js`；`pnpm build` 就是 `node start.js --build-only`。

- 依赖缺失时明确报错并指出 `pnpm install`；不自动安装、不联网。
- 源码比产物新或产物缺失时，按包拓扑重建；构建失败进 `.softlet/run.log`。
- 入口以 75 退出是「重建后回来」：重启并起下一代，端口沿用。
- 运行痕迹在 `.softlet/run.json` 与 `run.log`；同一 cell 的第二个实例拒绝启动。

验证：`pnpm build`。

迁移注意：构建只认各包自己的 `build` 脚本与 `OUT_DIR`，不要引入启动器不认识的构建器。
