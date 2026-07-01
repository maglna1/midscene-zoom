# taskbar-deep-locate-e2e Specification

## Purpose
TBD - created by archiving change taskbar-deep-locate-test. Update Purpose after archive.
## Requirements
### Requirement: deepLocate dump 标记 —— Service.dump 记录 deepLocate

服务 MUST 按调用方是否传 `deepLocate` 来记录 `ServiceDump.deepLocate`。
具体来说:

- 当调用方传 `deepLocate: true`,且 `Service.locate` 进了
  section-locator + 2x 放大的路径(`searchArea.trace.sourceRect` 非空)
  时,产出的 `ServiceDump` MUST 满足 `deepLocate === true`。
- 当调用方没传 `deepLocate`(或传 falsy)时,对应那次 locate 的 dump
  MUST NOT 出现 `deepLocate === true`;对普通 locate,`dump.deepLocate`
  必须是 falsy / undefined。

这条保证让 `agent.onDumpUpdate` 钩子拿到的 dump 能直接区分这次 locate
走了哪条路径(原生 section-locator vs 普通 locate)。

#### Scenario: 点击任务栏 Win 图标时 dump 记录 deepLocate
- **WHEN** 在真实 Windows 桌面上执行
  `agent.aiTap('Windows start button on the left side of the taskbar', { deepLocate: true })`
- **THEN** 该 prompt 对应的 locate `ServiceDump` 中 `deepLocate === true`

#### Scenario: 点击任务栏 Edge pin 时 dump 不记录 deepLocate
- **WHEN** 同一台 Windows 桌面上接着执行
  `agent.aiTap('Microsoft Edge icon pinned on the taskbar')`(不带 `deepLocate`)
- **THEN** 该 prompt 对应的 locate `ServiceDump` 中 `deepLocate` 不为 `true`(值为 falsy)

#### Scenario: deepLocate e2e 覆盖存在于 computer 包里
- **WHEN** 开发者在 Windows 机器上执行
  `MIDSCENE_TASKBAR_E2E=1 npx vitest run packages/computer/tests/ai/taskbar-deep-locate.test.ts`
- **THEN** 该 suite 跑起来,验证两次 `aiTap` 都落在正确的 UI 元素上,
  且 dump 字段符合上述两个 scenario

