# 任务栏 deepLocate e2e 测试 — 技术设计

## Context

midscene 的 `deepLocate: true` 选项走的是原生 section-locator + 2x 放大
链路，入口在 `packages/core/src/agent/agent.ts:543-560`（`aiTap`）→
`packages/core/src/yaml/utils.ts:175-234`（`buildDetailedLocateParam`）→
`packages/core/src/service/index.ts:189-267`（`resolveLocateSearchArea`）。
执行后会把 `deepLocate: !!searchArea.trace.sourceRect` 写入
`ServiceDump`（`packages/core/src/service/index.ts:155`）。

目前 `packages/computer/tests/ai/` 下没有针对这条路径的真实桌面 e2e
测试。同目录的 `zoom-e2e-*.test.ts` 覆盖的是 `MIDSCENE_ZOOM_STRATEGY`
那一套（`ZoomTrace` 字段），跟 deepLocate 是两条独立链路。

## Goals / Non-Goals

**Goals:**

- 验证 `aiTap(prompt, { deepLocate: true })` 在真实 Windows 桌面上
  能成功定位并点击任务栏的 Windows 开始按钮。
- 验证紧随其后的 `aiTap(prompt)`（不传 deepLocate）能成功点击
  任务栏上 Edge 的 pin。
- 验证 Edge 真的启动（`aiAssert` 兜底）。
- 验证 dump 里 Win 那个 locate task 的 `log.dump.deepLocate === true`，
  Edge 那个不携带 `deepLocate`（falsy）。

**Non-Goals:**

- 不验证 section-locator 内部的 2x 放大像素细节（那是产品代码职责）。
- 不验证 `MIDSCENE_ZOOM_STRATEGY`（zoomclick / ui-zoomer）那条链路
  —— 由 `zoom-e2e-*.test.ts` 覆盖。
- 不验证多显示器、多 DPI、跨语言等边界 —— 当前用例就一个 1920×1080
  默认布局的 Windows 桌面。

## Decisions

### 1. 测试文件命名 + 位置

`packages/computer/tests/ai/taskbar-deep-locate.test.ts`，跟
`zoom-e2e-qos.test.ts` / `zoom-e2e-pdf.test.ts` 平级，文件名带
`deep-locate` 关键字便于 grep。

**理由**：跟现有 e2e 模式对齐；不带 `zoom-e2e-` 前缀，因为这次
跑的是 deepLocate 不是 zoomclick。

### 2. 环境门用 `MIDSCENE_TASKBAR_E2E=1`

跟 `MIDSCENE_ZOOM_E2E` 同款：用 `describe.runIf('win32').skipIf(!env)`
组合。未设 env 时整个 suite 跳过（不是 fail）。

**理由**：跟现有 e2e 套件的 CI 行为保持一致，避免在 CI 上因为没有
真实 Windows 桌面而误判失败。

### 3. 超时 180s + 360s

- `vi.setConfig({ testTimeout: 180 * 1000 })` 文件级。
- `it('...', async () => { ... }, 360 * 1000)` 单测级。

**理由**：deepLocate 多一次 LLM 调用 + 2x 放大推断，单次 aiTap 实测
20~60s。两次 aiTap + 一次 aiAssert + 余量给截图 / 启动 Edge，360s 是
保守上界。

### 4. dump 捕获用 `agent.onDumpUpdate`

跟 `zoom-e2e-*.test.ts` 同款：

```ts
let lastExecDump: ExecutionDumpShape | null = null;
agent.onDumpUpdate = (_str: string, dump: unknown) => {
  lastExecDump = dump as ExecutionDumpShape;
};
```

**理由**：这是仓库里捕获 dump 的标准方式，不引入新的接入点。

### 5. 复用 `zoom-helpers.ts` 里的 `ExecutionDumpShape` 等类型

不要在测试文件里重写一份类型定义。

**理由**：`zoom-helpers.ts` 已经把 `ServiceDumpShape` / `ExecutionTaskShape`
等声明好了，且附了注释说明 ExecutionDump → tasks → log.dump 的嵌套关系。
复用避免 schema 漂移。

### 6. Win / Edge task 的匹配策略

用 `task.log.dump.userQuery.element`（prompt 字符串）做 `String.prototype.includes`
包含匹配：

```ts
const winTask  = tasks.find((t) =>
  String(t.log?.dump?.userQuery?.element).includes('Windows start button'));
const edgeTask = tasks.find((t) =>
  String(t.log?.dump?.userQuery?.element).includes('Microsoft Edge'));
```

**理由**：`deepLocate: true` 是 option，不会出现在 `userQuery.element`
里（参见 `packages/core/src/service/index.ts:147-156`，dumpData 只
记 `element: queryPrompt`）。所以 prompt 字符串就是干净的匹配键。

### 7. 不复用 `test-utils.ts` 里的 `openBrowserAndNavigate`

那个 helper 是用 `press Windows key` 键盘快捷键打开开始菜单，跟本测试
的"用 aiTap 点击 Win 图标"语义不同。本测试就是要覆盖 aiTap 点击
Win 图标这条路径，所以不复用。

**理由**：本测试的目的就是验证 aiTap + deepLocate，绕过去用键盘就
失去意义了。

### 8. aiAssert 措辞

`agent.aiAssert('Microsoft Edge window is visible on the desktop')`。

**理由**：不指定窗口细节（标签栏、地址栏等），让 LLM 自适应 Edge
不同版本的 UI 变化。如果后续版本 Edge UI 改动导致 assert 误判，再
收敛措辞。

### 9. 跳过开始菜单消失的竞态

第一次 aiTap 之后用 `await sleep(1500)` 等开始菜单完全展开，然后
第二次 aiTap 直接点 Edge pin。如果 Edge pin 在任务栏上的位置正好
被开始菜单遮挡，`sleep` 时长不够时可以让用户调长；当前实现假设
Win11 默认开始菜单是"浮在任务栏之上"。

**理由**：实测主流 Win10/11 默认布局下，开始菜单不会覆盖任务栏
pin 区。保留 `sleep` 作为最简单的同步手段；后续若需要更稳健可以
替换成 `aiWaitFor('Start menu is open')`。

## Risks / Trade-offs

- **依赖真实 Windows 桌面**：跟 `zoom-e2e-*.test.ts` 同款，不在 CI
  跑。**Mitigation**：env-gated，未设 env 时跳过。
- **依赖 Edge 在任务栏有 pin**：测试机上 Edge 必须有任务栏 pin。
  **Mitigation**：在测试文件顶部加 docstring 说明这个前提，失败时
  引导用户检查任务栏。
- **依赖 LLM 对"Microsoft Edge" / "Windows start button"的视觉识别稳定性**：
  这两个都是标准 Windows 元素，主流 VLM 都见过。**Mitigation**：
  如果某个模型识别失败，把 prompt 改成该模型偏好的措辞就行。
- **deepLocate vs 普通 locate 的额外耗时**：deepLocate 多一次 LLM
  + 2x 放大；用 180s / 360s 双层 timeout 兜住。**Mitigation**：文件
  顶部 docstring 标注"慢测试"，跟 `zoom-e2e-*.test.ts` 风格一致。
- **`onDumpUpdate` 触发时机**：`agent.ts:159-167` 是在 dump 生成
  后才回调，所以断言在 `aiAssert` 之后跑一定能看到 Win / Edge 的
  dump。**Mitigation**：跟 `zoom-e2e-qos.test.ts` 同样依赖的
  onDumpUpdate 行为，参考该测试的 dump 验证写法。

## Migration Plan

不适用。纯增量测试文件，删除即撤销。

## Open Questions

- 后续若发现某些 VLM 模型在任务栏场景下 deepLocate 反而比普通 locate
  更慢或更不准，是否需要加一个对照实验（同一个 Win 图标，分别用
  deepLocate 和普通 locate 跑 N 次统计成功率 / 耗时）？当前 proposal
  不包含这个实验，按需追加。
- 如果 Win11 后续默认隐藏任务栏 pin 里的 Edge（已知的"任务栏优化"），
  本测试会失败。届时可以追加 `MIDSCENE_TASKBAR_REQUIRE_EDGE_PIN=1`
  或改用 "type Edge in search box" 这条路径。