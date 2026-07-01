# 持久化 zoom 截图 — 变更提案

## Why

当 `zoomStrategy !== 'off'` 时,midscene 在把截图送给 VLM 之前会做多次
"裁剪 + 放大"。目前这些裁剪只活在内联的 `ZoomTrace.cropRects`
(`Rect + depth + scaled dims`) 里 —— 喂给模型的像素本身在 LLM 调用返回
后就消失了。线上 `aiLocate` / `aiQuery` 命中错 bbox 时,根本回答不了
那个最直接的问题:*"模型当时看到的是不是我们以为的那个区域?"*
只有几何信息,没有图像。

需要一个调试接口,把这些裁剪落盘,并和已经写到 report dump 里的
`ServiceTaskInfo` 串起来。开发者打开 dump 后能看到 VLM 当次评分的实际
crop,直接基于它复现 / 调试。

## What Changes

- **新增 env**:`MIDSCENE_ZOOM_PERSIST_SCREENSHOTS`,opt-in,默认 `false`。
  设成 `true` 才落盘;其他取值都不写盘(零开销)。
- **新增 `IZoomConfig` 字段**:`persistScreenshots?: boolean`,按 agent
  维度覆盖 env(优先级见 Capabilities)。
- **新增 helper**:`persistZoomScreenshot(...)`,放在
  `packages/core/src/ai-model/inspect-zoom.ts`,和 `runZoomClick` /
  `runUiZoomer` 一起。形参:`{ callId, stage, depth?, imageBase64, originalRect, scaledSize }`,
  写一个 PNG + sidecar JSON 到按 call 切分的子目录里。
- **接入点**:`runZoomClick` 的 `prezoomPatches` (NxN 网格) 和每次
  `cropByCenter` (两策略共用的迭代轮) + `runUiZoomer` 进入
  `S <= gatingThreshold` 分支后的那次 `cropByCenter`。**不**持久化
  原图 `context.screenshot.base64`(报告 dump 的截图段已经存了)。
- **失败策略**:尽力而为,不让落盘错误打断 `Service.locate`。
  `try/catch` 吞掉,通过 `getDebug('ai:zoom')` 输出 warning。
- **公开 API 不变**:`ZoomTrace` 形态保留;开启持久化时,
  `taskInfo.zoomTrace.cropRects[]` 里每个条目多一个可选字段
  `persistedAssetPath`,指向那个 PNG。
- **默认行为不变**:纯 opt-in,CI / 生产零影响。

## Capabilities

### New Capabilities

- `zoom-screenshot-persistence`:把 midscene 在
  `AiLocateElementWithZoom` 期间实际送给 VLM 的截图(两个策略都覆盖,
  包括 prezoom patch、迭代 crop、uizoomer 的 gaussian-crop 回退分支)
  选择性落盘。本能力约束 env / opt / config 的优先级、sidecar 元数据、
  失败处理和默认 no-op 行为。

### Modified Capabilities

无。本变更新增一个 opt-in 能力,不动现有 spec 的需求面(`openspec/specs/`
目前还没有 zoom 相关 spec,无需 delta)。

## Impact

- **代码**:
  - `packages/core/src/ai-model/inspect-zoom.ts` —— 加 helper;在
    `runZoomClick` / `prezoomPatches` / `runUiZoomer` 三处接进去。
  - `packages/core/src/ai-model/index.ts` —— helper 不外暴。
  - `packages/core/src/types.ts` —— `ZoomCropRect` 增加可选
    `persistedAssetPath?`,前向兼容(只新增)。
  - `packages/shared/src/env/types.ts` + `constants.ts` ——
    `MIDSCENE_ZOOM_PERSIST_SCREENSHOTS` 常量;
    `ZOOM_CONFIG_KEYS` 表。
  - `packages/shared/src/env/parse-model-config.ts` —— 把 env 解析到
    `IZoomConfig.persistScreenshots`。
- **API**:`IZoomConfig` 多一个 `persistScreenshots?: boolean`,无破坏。
- **依赖**:零。新增逻辑复用 `packages/core/src/dump/screenshot-store.ts`
  里的 `writeFileAsync` + `mkdir`。
- **磁盘**:opt-in。最坏情况(每次 locate):
  - ZoomClick(2×2 patch + 3 轮 crop)=> ~6 张 PNG(单张百 KB 级);
    加上 `manifest.json`。
  - UI-Zoomer(只在 `S <= gatingThreshold` 分支,投票胜出时零文件)
    => 1 张 PNG。
- **测试**:helper 的单测(目录布局、sidecar、失败吞掉);一次集成测试,
  拿 fixture 图跑 `runZoomClick` 断言 PNG 真的落盘;computer e2e 复用
  `onDumpUpdate`,确认 `taskInfo.zoomTrace.cropRects[].persistedAssetPath`
  出现在 dump 里。
- **迁移**:无,纯增量;回滚就 unset env 或去掉 `persistScreenshots: true`。
