# tests

测试按运行环境分两层；包内测试与源码同目录，不放在这里。

## 两层

- `pnpm test`：源码级，不依赖 `dist/`。收：
  - `packages/<pkg>/src/**/*.test.ts`：模块、契约与包内测试；
  - `packages/<pkg>/ui/**/*.test.ts`：页面侧测试；
  - `tests/integration/**/*.test.ts`：确实同时依赖多个包的测试；
  - `tests/tools/**/*.test.ts`：只测顶层 `tools/` 的测试。
- `pnpm test:e2e`：构建/进程级，只收 `tests/e2e/**/*.e2e.ts`：复制、干净构建、启动、热替换。

`smoke`、`probe`、`walkthrough` 是运行时检查，不属于上述两个套件；按改动面运行。

## 放哪里

- 只测一个包：放在该包源码旁边；会产出产物的包在构建时排除测试。
- 同时测两个包：放 `tests/integration/`。
- 只测顶层工具：放 `tests/tools/`。
- 需要真实构建、启动或热替换：放 `tests/e2e/`，后缀用 `.e2e.ts`。

## 常用手势

```sh
pnpm test packages/cell-host/src/config.test.ts  # 只跑一个测试文件
pnpm test packages/cell-host                    # 只跑一个包
pnpm test tests/integration                     # 只跑跨包集成测试
pnpm test                                       # 全部源码级测试
pnpm check                                      # 类型检查 + 源码类型检查 + ADR 检查
pnpm test:e2e tests/e2e/hot-reload.e2e.ts       # 只跑一条系统级测试
pnpm verify                                     # 构建 + check + test + e2e + smoke + probe
```

`vitest related` 只沿导入图找测试；读 CSS、读文件或按路径断言的测试不会被发现，它只是辅助，不是门禁。
