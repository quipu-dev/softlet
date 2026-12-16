# tests

测试按运行环境分两层；包内测试与源码同目录，不放在这里。

## 两层

- `pnpm test`：源码级，不依赖 `dist/`；收哪些文件看 `vitest.config.ts` 的 `test.include`。
- `pnpm test:e2e`：构建/进程级（复制、干净构建、启动、热替换）；收哪些文件看 `vitest.e2e.config.ts` 的 `test.include`。

`smoke`、`probe`、`walkthrough` 是运行时检查，不属于上述两个套件；按改动面运行。

## 放哪里

- 只测一个包：放在该包源码旁边；会产出产物的包在构建时排除测试。
- 同时测两个包：放 `tests/integration/`。
- 只测顶层工具：放 `tests/tools/`。
- 需要真实构建、启动或热替换：放 `tests/e2e/`（后缀见 `vitest.e2e.config.ts`）。

## 常用手势

```sh
pnpm test packages/cell-host/src/config.test.ts  # 只跑一个测试文件
pnpm test packages/cell-host                    # 只跑一个包
pnpm test tests/integration                     # 只跑跨包集成测试
pnpm test                                       # 全部源码级测试
pnpm test:e2e tests/e2e/hot-reload.e2e.ts       # 只跑一条系统级测试
pnpm verify                                     # 合并前的完整验证
```

各脚本的组成见 `package.json#scripts`。

`vitest related` 只沿导入图找测试；读 CSS、读文件或按路径断言的测试不会被发现，它只是辅助，不是门禁。
