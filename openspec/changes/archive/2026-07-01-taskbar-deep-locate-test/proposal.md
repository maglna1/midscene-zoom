# 任务栏 deepLocate e2e 测试 — 变更提案

## Why

`deepLocate: true` 已经在 midscene 原生的 section-locator + 2x 放大链路里
落地（`packages/core/src/service/index.ts:202-247`），但目前在
`packages/computer/tests/ai/` 下没有任何 e2e 测试覆盖"用户主动传
`deepLocate: true` 时，`Service.locate` 真的把 `deepLocate: true` 写入
`ServiceDump`"这条路径。`zoom-e2e-*.test.ts` 覆盖的是另一条链路
（`MIDSCENE_ZOOM_STRATEGY=zoomclick` + `ZoomTrace`），跟 deepLocate 是
两个独立的特性。

需要一个真实桌面 e2e 测试，串起 `agent.aiTap(prompt, { deepLocate: true })`
→ `buildDetailedLocateParam` → `Service.locate` → `ServiceDump.deepLocate`
这条完整链路，并验证 dump 里 deepLocate 字段的值跟调用方传入的开关一致。

任务栏是天然的小目标场景：开始按钮和任务栏 pin 都是 32~40px 量级的图标，
正好是 deepLocate 适用的形态。两个图标对比测试（一个开、一个不开）也能
直接展示开关的差异。

## What Changes

- **新增测试文件**：`packages/computer/tests/ai/taskbar-deep-locate.test.ts`。
- **测试流程**：
  1. `agent.aiTap('Windows start button on the left side of the taskbar', { deepLocate: true })`
     —— 走 section-locator + 2x 放大路径。
  2. `sleep` 等开始菜单动画完成。
  3. `agent.aiTap('Microsoft Edge icon pinned on the taskbar')` —— 普通
     locate，不传 `deepLocate`。
  4. `agent.aiAssert('Microsoft Edge window is visible on the desktop')`
     兜底验证 Edge 真的启动了。
  5. 通过 `agent.onDumpUpdate` 捕获 dump，断言 Win 那个 locate task 的
     `log.dump.deepLocate === true`，Edge 那个的 `log.dump.deepLocate`
     是 falsy。
- **环境门**：`MIDSCENE_TASKBAR_E2E=1` 才跑；否则 `describe.skipIf`
  跳过整个 suite，不污染 CI。
- **平台门**：`describe.runIf(process.platform === 'win32')`，非 Win 跳过。
- **不修改任何产品代码**：纯测试增量。

## Capabilities

### New Capabilities

无。本变更只新增一个 e2e 测试文件，不引入新的对外能力。

### Modified Capabilities

无。本变更不动任何现有 spec 的需求面。`openspec/specs/` 目前为空，
没有需要 delta 的 spec。

## Impact

- **代码**：仅新增 `packages/computer/tests/ai/taskbar-deep-locate.test.ts`。
  复用既有依赖（`vitest`、`@midscene/core/utils` 的 `sleep`、
  `ComputerAgent` / `ComputerDevice`）。
- **API**：无。
- **依赖**：无新增。
- **测试本身**：
  - 单测超时 180s（vitest 默认 5s 不够，deepLocate 路径多一次 LLM 调用）。
  - `it` 块超时 360s，留余量给两次 aiTap + 一次 aiAssert。
  - 跟同目录 `zoom-e2e-qos.test.ts` / `zoom-e2e-pdf.test.ts` 平级，
    不共享 fixtures（不需要；这是单文件独立 suite）。
- **CI**：未设 `MIDSCENE_TASKBAR_E2E` 时整个 describe 跳过，不增加 CI 失败。
- **迁移**：无，纯增量。