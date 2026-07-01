# 持久化 zoom 截图 — 实施任务

## 1. env 常量 + 解析

- [ ] 1.1 在 `packages/shared/src/env/constants.ts` 新增字符串常量
      `MIDSCENE_ZOOM_PERSIST_SCREENSHOTS`,加入 `STRING_ENV_KEYS` 与
      `MODEL_ENV_KEYS`(并视情况加入 `ZOOM_CONFIG_KEYS`)。
- [ ] 1.2 在 `packages/shared/src/env/types.ts` 的 `IZoomConfig` 接口
      增加 `persistScreenshots?: boolean`。
- [ ] 1.3 在 `packages/shared/src/env/parse-model-config.ts` 解析新增
      env:`'true'` / `'1'` → `true`;其他值 → 不写入字段(默认未设)。
- [ ] 1.4 在 `packages/shared/tests/unit-test/env/` 加若干单测覆盖
      三种真值(`true` / `1` / 其他)。

## 2. 公共类型扩展

- [ ] 2.1 在 `packages/core/src/types.ts` 给 `ZoomCropRect` 增加
      `persistedAssetPath?: string`(纯可选,历史 dump 兼容)。

## 3. 持久化 helper

- [ ] 3.1 在 `packages/core/src/ai-model/inspect-zoom.ts` 顶部新增
      `resolvePersistScreenshots(opts, modelConfig)` —— 严格按优先级
      解析,返回 `boolean`。
- [ ] 3.2 同文件新增 `persistZoomScreenshot(args)` 内部 helper,负责
      `mkdir -p`、PNG 落盘、首次写 `manifest.json`、幂等去重。
- [ ] 3.3 复用 `packages/core/src/dump/screenshot-store.ts`
      的 `writeFileAsync` + `dirname(reportPath)` 路径解析,不动
      `ScreenshotStore` 自身的语义。

## 4. assetsRoot 注入

- [ ] 4.1 给 `AiLocateElementWithZoomOptions` 增加 `assetsRoot?: string`
      字段(可选,SDK 注入)。
- [ ] 4.2 在 `Service.locate`(`packages/core/src/service/index.ts`)
      调用 `AiLocateElementWithZoom` 时传入 `assetsRoot`,值取
      `dirname(taskInfo.dumpPath)`,若无可用则用
      `process.env.MIDSCENE_ZOOM_ASSETS_DIR`,再否则相对 cwd。
- [ ] 4.3 helper 入口 `path.resolve(assetsRoot)`,相对路径也走 resolve
      后再用,避免 cwd 漂移。

## 5. 接入 `runZoomClick` 与 `prezoomPatches`

- [ ] 5.1 `prezoomPatches` 内层 `cropByRect` 后调
      `persistZoomScreenshot(...)`,`stage='patch'`,`depth=0`,
      `patchIndex=r*patchSize+c`,`sourceRect=patch`。
- [ ] 5.2 `runZoomClick` 每轮 `cropByCenter` 后调
      `persistZoomScreenshot(...)`,`stage='crop'`,`depth` 取循环变量,
      `sourceRect=crop.rect`,`scaledSize={width:crop.width, ...}`。
- [ ] 5.3 把返回的 `persistedAssetPath` 写到对应 `cropRects[i]`。

## 6. 接入 `runUiZoomer`

- [ ] 6.1 仅在 `S <= gatingThreshold` 走裁剪分支后,`cropByCenter`
      完成后调 `persistZoomScreenshot(...)`,`stage='refine'`,
      `depth=1`,`sourceRect=cropRect`,`scaledSize` 同上。
- [ ] 6.2 把 `persistedAssetPath` 写回 `cropRects[0]`。
- [ ] 6.3 投票胜出分支(`S > gatingThreshold`)**不**写盘。

## 7. 单测

- [ ] 7.1 `packages/core/tests/unit-test/inspect-zoom.test.ts` 加
      `persistZoomScreenshot` 多个场景:
      - 写盘成功 → `manifest.json` 有条目
      - 同 key 二次调用 → 幂等(不重复写 PNG)
      - 给只读目录 → 走 catch 不抛,`persistedAssetPath === undefined`
      - opts/config/env 优先级矩阵
- [ ] 7.2 `packages/shared/tests/unit-test/parse-model-config.test.ts`
      加 env 真值 / 假值 / 未设三个 case。

## 8. 集成测试(fixture 级)

- [ ] 8.1 新增 `packages/core/tests/integration/zoom-persist.test.ts`,
      复用既有 fixture 图(可选最小尺寸 PNG),调 `runZoomClick`(
      `patchSize=2`, `inDepth=2`),断言:
      - 目录里恰好 5 张 PNG(`4 patches + 2 rounds` 中 `4` 个 patch
        因 `prezoomPatches` 不重复的 patch 一律落盘;`inDepth=2`
        给出 2 张 `crop` 类)
      - `manifest.json` 中 `cropRects.length === 5`
      - 每个 `cropRects[i].file` 与磁盘文件名一致

## 9. 计算机 e2e 扩展

- [ ] 9.1 在 `packages/computer/tests/ai/zoom-helpers.ts` 或新增
      `zoom-persist.test.ts`,在已经搭好的 `onDumpUpdate` 通道上跑
      `ComputerAgent.aiLocate(...)`,断言
      `task.log.dump.taskInfo.zoomTrace.cropRects[0].persistedAssetPath`
      真在 dump 里。
- [ ] 9.2 关闭 env 重跑同一 case,断言 `persistedAssetPath` 缺席。

## 10. 校验与文档

- [ ] 10.1 `pnpm run lint` 必须过。
- [ ] 10.2 `npx nx test core`(含新增单测 + 集成测试)全过。
- [ ] 10.3 `npx nx test shared` 全过(env 解析相关单测)。
- [ ] 10.4 验证 `npx nx build core` + `npx nx build shared` 通过
      (新增导出类型对齐)。
- [ ] 10.5 在 `zoom_integration_changes.md` 末尾追加本变更段落,
      列改动文件 + 默认行为兼容性 + 回滚步骤(沿用 plan 风格)。

## 11. 落地文档(可选,后续)

- [ ] 11.1 双语 site doc:在 `apps/site/docs/{en,zh}/blog` 加一篇
      「调试 zoom:把 VLM 看到的图保存到本地」的简短指引,涵盖 env
      用法 + 文件结构 + 一段截屏展示。
