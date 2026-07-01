## 1. 创建测试文件

- [x] 1.1 在 `packages/computer/tests/ai/taskbar-deep-locate.test.ts`
      新建 vitest 测试文件,使用 `describe.runIf(process.platform === 'win32')`
      + `describe.skipIf(!process.env.MIDSCENE_TASKBAR_E2E)` 的组合门控。
- [x] 1.2 文件顶部写 docstring,说明:这是个单机烟雾测试;依赖 Windows
      任务栏上有 Edge 的 pin;本地跑法
      (`MIDSCENE_TASKBAR_E2E=1 npx vitest run ...`);CI 上未设 env
      时会跳过。风格跟 `zoom-e2e-qos.test.ts` / `zoom-e2e-pdf.test.ts`
      对齐。

## 2. setup + dump 捕获

- [x] 2.1 `vi.setConfig({ testTimeout: 180 * 1000 })` 设文件级超时。
- [x] 2.2 `describe` 回调内 `useZoomEnvLifecycle()` 钩子先注册(虽然
      本测试不依赖 `MIDSCENE_ZOOM_STRATEGY`,但保持跟同目录 e2e 测试
      一致的钩子开销可以忽略,顺手就用了;若发现无用,可去掉)。
      —— **决策点**:要不要真用这个钩子,取决于实现时是否需要 env
      保存 / 还原逻辑。本测试本身不需要,但保留它能让文件级 setup
      跟邻居保持一致,review 时好对比。先按"用"实现,真不需要再删。
- [x] 2.3 `beforeAll` 里 `new ComputerDevice({})`、
      `new ComputerAgent(device, { aiActionContext: '...' })`,
      然后 `await device.connect()`。
- [x] 2.4 注册 `agent.onDumpUpdate = (_str, dump) => { lastExecDump = dump }`,
      类型用 `ExecutionDumpShape`(从 `./zoom-helpers` 导入)。

## 3. 测试主体 —— 三步 + 一个断言

- [x] 3.1 `it('点击任务栏 Win 开始按钮 + 任务栏上 Edge pin', async () => { ... }, 360 * 1000)`。
- [x] 3.2 第一步:`await agent.aiTap('Windows start button on the left side of the taskbar', { deepLocate: true })`。
      这是这次测试的核心 —— 验证 `deepLocate: true` 透传到 `Service.locate`。
- [x] 3.3 `await sleep(1500)` 等开始菜单动画完成(决策点见 design.md
      第 9 条;如果实跑发现不够再调)。
- [x] 3.4 第二步:`await agent.aiTap('Microsoft Edge icon pinned on the taskbar')`,
      **不传** `deepLocate`。
- [x] 3.5 `await agent.aiAssert('Microsoft Edge window is visible on the desktop')`
      兜底验证 Edge 真的启动了。

## 4. dump 断言

- [x] 4.1 从 `lastExecDump.tasks` 过滤 `type === 'locate'` 的 task。
- [x] 4.2 用 `String(task.log?.dump?.userQuery?.element).includes('Windows start button')`
      找到 Win 那个 task;
      用 `String(task.log?.dump?.userQuery?.element).includes('Microsoft Edge')`
      找到 Edge 那个 task。
- [x] 4.3 `expect(winTask?.log?.dump?.deepLocate).toBe(true)`。
- [x] 4.4 `expect(edgeTask?.log?.dump?.deepLocate).toBeFalsy()`。
- [x] 4.5 加 `expect(winTask).toBeDefined()` 和 `expect(edgeTask).toBeDefined()`
      做 fail-fast:如果 dump 里压根没记录这两个 prompt(说明 onDumpUpdate
      没拿到 / LLM 没真的执行),直接报错,不要让后面的 undefined 默默通过。

## 5. 本地验证

- [x] 5.1 在 Windows 机器上,
      `MIDSCENE_TASKBAR_E2E=1 npx vitest run packages/computer/tests/ai/taskbar-deep-locate.test.ts`
      跑通,目测 30~90s 出结果。
- [x] 5.2 故意把 `deepLocate: true` 注释掉再跑一次,确认 dump 断言
      在 `deepLocate` 缺失时会失败 —— 用反向用例证明断言有效。
- [x] 5.3 不设 `MIDSCENE_TASKBAR_E2E` 跑一次,确认 describe 被
      skip,不进 `it` 块。

## 6. 归档

- [x] 6.1 测试稳定后,跑 `openspec validate taskbar-deep-locate-test`
      确认无 lint 报错。
- [x] 6.2 按仓库惯例归档 change(`openspec archive taskbar-deep-locate-test`)。