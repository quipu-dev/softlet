---
description: node start.js 是唯一入口：依赖检查、按需重建、按包输入摘要复用与执行入口
---

# build

入口：`start.js`；`package.json#scripts.build` 是 `--build-only` 的别名。

- 依赖缺失时明确报错并指出 `pnpm install`；不自动安装、不联网。
- 构建输入（源文件集合、大小、时间戳、根文件）变化或产物缺失时重建；`--build-only` 输入未变直接成功退出，不取构建锁、不启动编译器。
- 按包输入摘要（包内文件 + 工作区依赖闭包）复用未变的包：不编译，原产物留在 `dist/<包>`，硬链接进 stage 供依赖方编译；日志列出 reused 包。
- 失败保留 `.softlet/stage` 与 `.softlet/cache`（`tsbuildinfo`），只恢复工作区链接；不把一次语法错误变成下一次冷构建。
- 启动层以进程组运行构建子进程，超时/关停整组终止；快照由 `dist/` 硬链接而成（跨设备回退拷贝），`dist/<包>` 每次替换换 inode，旧快照不受影响。
- 没有 `build` 脚本的源码包（shell）不生成独立产物，`node_modules/@softlet/shell` 留在源码链接；`linkPackages` 目标未变就跳过。
- 入口以退出码 75 退出表示请求换代（`POST /api/restart`）：启动器重建输入已变的产物并在同端口起新进程；时间窗内反复 75 视为启动循环并退出 1（阈值见 `start.js`）。其它退出码照旧跟着退出；更新由入口内 `apply` 热替换完成。
- 运行痕迹在 `.softlet/run.json` 与 `run.log`；同一 cell 的第二个实例拒绝启动。

验证：`pnpm build`。

迁移注意：构建只认各包自己的 `build` 脚本与 `OUT_DIR`，不要引入启动器不认识的构建器；不要就地改写 `dist/` 文件（旧快照是它的硬链接）。
