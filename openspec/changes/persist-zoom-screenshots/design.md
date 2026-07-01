# 持久化 zoom 截图 — 技术设计

## Context

`AiLocateElementWithZoom`(`packages/core/src/ai-model/inspect-zoom.ts`)
在 `strategy !== 'off'` 时会多次把同一张截图裁剪 + 放大后送给 VLM。现有
可观测性的最小集合:

- `ZoomTrace.cropRects`:几何信息(`Rect + depth + scaled dims`)
- `reportPath` dump JSON 里的原图引用(`ScreenshotStore` 落在
  `<reportDir>/screenshots/<id>.png`)

**缺**:每次实际喂给 VLM 的 crop 像素本身只在内存里活到 LLM 调用返回。
线上 `aiLocate` 落错时,无法回答"模型当时看到的图到底是哪张"。

`packages/core/src/dump/screenshot-store.ts` 已经提供了
`writeFileAsync(buffer)` + 幂等缓存 + `dirname(reportPath)` 路径解析。
本设计以它为基础,加一层 zoom 专属的写盘 helper。

`reportPath` 的取值:

- Web/Android/iOS:`packages/core/src/utils.ts` 生成
  (`MIDSCENE_RUN_DIR` 等 env 控制,默认相对 cwd)
- Computer:`packages/computer` 同上,通过 agent / service 注入

## Goals / Non-Goals

**Goals:**

- 离线可复现:开发者拿到一个 dump 后能直接打开 VLM 当次评分的实际 crop。
- 与现有 dump 流对齐:PNG 落在 dump 同级目录,sidecar JSON 里关联
  `cropRects` 条目。
- 默认无开销:不设 env 时零文件、零分支、零新增循环。
- 失败容错:落盘错误不阻断 `Service.locate`。

**Non-Goals:**

- 不持久化原图 / LLM 响应 / usage(这些本来就在 dump 里)。
- 不提供云上传、不清理旧文件(留给上层清理策略,与 zoom 无关)。
- 不改 `runZoomClick` / `runUiZoomer` 的算法输出(只在边界处多一行
  副作用)。
- 不引入新依赖。

## Decisions

### D1. 落地路径落在 dump 同级目录

```
<reportDir>/
├── run.json                  ← 已有
├── screenshots/<id>.png      ← 已有(ScreenshotStore)
└── zoom/                     ← 新增
    └── <callUuid>/           ← 每次 AiLocateElementWithZoom 一个 UUID
        ├── 00_direct_<WxH>.png
        ├── 01_patch_0_0_<WxH>.png
        ├── ...
        ├── 10_crop_<WxH>.png
        └── manifest.json
```

理由:

- 与 `dump/screenshot-store.ts` 既有的 `<reportDir>/screenshots/` 同源,
  复盘时一处打开。
- 用 `<callUuid>` 而不是 timestamp,因为同一秒里可能有并发 locate
  (computer 多 display 的 agent)。

### D2. 触发优先级 —— 完全对齐 plan §4.2 既有规则

```
opts.persistScreenshots                (4) agent 层显式
  > modelConfig.zoomConfig.persistScreenshots   (3) 配置
  > process.env.MIDSCENE_ZOOM_PERSIST_SCREENSHOTS === 'true'  (2) env
  > false                              (1) 关闭
```

新增 `resolvePersistScreenshots(opts, modelConfig)` 跟既有的
`resolveZoomStrategy` 同文件、同形态。

### D3. helper 接口

```ts
// packages/core/src/ai-model/inspect-zoom.ts (内部函数)
export async function persistZoomScreenshot(args: {
  callId: string;                 // AiLocateElementWithZoom 入口处 randomUUID
  stage: 'direct' | 'patch' | 'crop' | 'refine';
  depth: number;                  // 0=prezoom, 1..N=iter
  patchIndex?: number;            // patch 时用,r*c 网格序号
  imageBase64: string;            // PNG base64,无 data-uri 前缀
  sourceRect: Rect;               // 在原图坐标系下的 crop 框
  scaledSize: { width: number; height: number };
  assetsDir: string;              // 由调用方算好
}): Promise<string | undefined>   // 返回落盘后的相对路径;落盘失败返回 undefined
```

实现要点:

- 文件名 `<stage>[_patch_<r>_<c>]_<depth>_<w>x<h>.png`,zero-pad depth
  (`00`,`01`,`02`)便于字典序排列。
- 用 `screenshot-store.ts` 的 `writeFileAsync(absolutePath, buffer)`,
  不自己再开 fs 调用。
- 单个 call 内同 `{stage, depth, patchIndex}` 复用一张 PNG(幂等),
  与 ScreenshotStore 的 `writtenFileIds` 同思路。
- `manifest.json` 首次写入时写,字段:`{ callId, strategy, attempts,
  cropRects: [{...sidecarEntry}] }`,跟 `ZoomTrace.cropRects` 同结构
  顺序。

### D4. 接入点(算法内部加钩子)

| 位置 | 阶段 | 是否写盘 |
|---|---|---|
| `runZoomClick` ① 全图调用 `locateOnImage` 前 | `direct` | **不写**(原图已在 dump 里,算法并未裁剪)|
| `prezoomPatches` 内层每次 `cropByRect` 后 | `patch` | 写 |
| `runZoomClick` ② 每轮 `cropByCenter` 后 | `crop` | 写 |
| `runUiZoomer` S > gatingThreshold(投票胜出) | —— | **不写**(无新图)|
| `runUiZoomer` S <= gatingThreshold 后的 `cropByCenter` | `refine` | 写 |

### D5. `ZoomCropRect` 增量改动

```ts
export interface ZoomCropRect extends Rect {
  depth: number;
  scaledWidth: number;
  scaledHeight: number;
  /** 落盘后相对 reportDir 的路径;未启用持久化时不出现 */
  persistedAssetPath?: string;
}
```

只在 `persistZoomScreenshot` 成功后设;失败或未启用时字段缺失,
旧 dump 100% 兼容。

### D6. 失败处理

```ts
try {
  await persistZoomScreenshot({...});
} catch (err) {
  debugZoom('failed to persist zoom screenshot (%s): %s', callId, err);
  // 不上抛,不修改 cropRects,返回的 persistedAssetPath 为 undefined
}
```

刻意不抛 —— locate 失败影响业务;截图存不上只影响调试。

### D7. 路径分配

`AiLocateElementWithZoom` 入口算一次 `assetsDir =
join(dirname(reportPath), 'zoom', callUuid)`,向下传。`reportPath` 已经
在 `Service.locate` 的 taskInfo 里,以现有方式从
`globalConfigManager` / agent opt 拿到即可。如果 dump 还没初始化
(罕见,比如 unit test 里直接调),`assetsDir` 用
`./midscene-zoom-assets/<callUuid>`,由 tests 提供 env 覆盖。

注:`inspect-zoom.ts` 当前没有 `reportPath` 入参。**设计修改路径**:
让 `AiLocateElementWithZoom` 接受新的 `assetsRoot?` 字符串,在
`Service.locate` 里给默认 `dirname(reportPath)`,把改动控制在两层内。

### D8. 没有 clearModelConfigMap 风险

跟 `packages/computer/tests/ai/zoom.test.ts` 提到的坑无关:env 注入只
需要 `process.env.MIDSCENE_ZOOM_PERSIST_SCREENSHOTS=true`,
`globalModelConfigManager` 会读到 —— 它认 env。但注意:

- env 真值解析走 `parseBool`(`'true'` / `'1'` 都算开),不能直接
  `=== 'true'`,以和 `packages/shared/src/env` 既有风格一致。

### D9. 单测 / 集成测试

- `persistZoomScreenshot` 纯函数单测(传 `tmpDir` 当 `assetsDir`):
  - 写盘成功 → manifest 含条目
  - 二次调用同键 → 不重复写
  - 给一个只读目录 → catch 后返回 undefined
- 一个 fixture-level 测试,用 fixture 图跑 `runZoomClick`(默认
  `inDepth=2, patchSize=2`)断言:
  - PNG 文件数量 = `1 (direct 不写) + 4 (patches) + 2 (rounds)`
    = 6
  - `manifest.json` 6 个条目
  - 每条 entry 的 `persistedAssetPath` 跟文件名对得上
- e2e 在 `packages/computer/tests/ai/zoom-helpers.ts` 已经搭好的
  `onDumpUpdate` 通道里加一个 case,断言
  `cropRects[].persistedAssetPath` 在 dump 里。

## Risks / Trade-offs

- **R1 路径泄露**:`assetsDir` 在 dump 还没初始化时默认 cwd;CI 跑乱可能把
  PNG 写到工件目录之外。  **Mitigation**:helper 第一行强制
  `assetsDir = path.resolve(assetsDir)`,否则抛(不静默落入默认)。
  提供 env `MIDSCENE_ZOOM_ASSETS_DIR` 兜底。
- **R2 大磁盘**:开启后每个 locate 写 ≤ 6 张 PNG,小图 OK,极端
  1920×1080 + scale=2 × 3 轮 ≈ 几百 MB / 调用。  **Mitigation**:
  doc 里说明默认关闭;`IZoomConfig.maxAssetBytes?` 留作未来限流(本
  PR 不实现,留给后续)。
- **R3 并发 locate 同 `callUuid`**:同一 agent 并发调用 inspect 时
  `randomUUID()` 几乎不会撞,但 `mkdir` 有竞态。  **Mitigation**:
  `mkdir({ recursive: true })`,Node 14+ 是原子的。
- **R4 测试 flakiness**:集成测试靠真实 PNG,跨平台 PNG 大小不严格。
  **Mitigation**:断言检查文件存在 + manifest 字段,不比较字节。
- **R5 既有 dump 兼容性**:`ZoomCropRect.persistedAssetPath` 是 optional,
  历史 dump 反序列化仍合法(已知 OpenSpec 偏好 additive)。
- **R6 路径跨平台**:`path.join` 跨平台;但在 dump JSON 里给的是相对路径,
  dump viewer 需要从 `dirname(reportPath)` 解。

## Migration Plan

- 部署:纯增量,无需迁移脚本。
- 启用方式:
  - 用户:export `MIDSCENE_ZOOM_PERSIST_SCREENSHOTS=true`
  - 测试:在 test 里 `process.env[...] = 'true'`,走既有的
    `useZoomEnvLifecycle` helper。
- 回滚:
  1. unset env / 不传 `persistScreenshots: true`
  2. 残留 PNG 留在 `<reportDir>/zoom/`,由上层清理逻辑统一处理(与
     `screenshots/` 同源)。

## Open Questions

- O1:`reportPath` 在 `inspect-zoom.ts` 现状拿不到。要在
  `AiLocateElementWithZoom` options 里加 `assetsRoot?`,还是把
  `reportPath` 放到 `globalConfigManager` 自动查到?倾向后者,但要
  看是否影响其他 SDK(web/android 是否有同名 env)。
- O2:`callUuid` 真的需要 UUID 吗?用 `service.taskInfoDumpId` 复用
  是否够简单?等 O1 一起定。
- O3:Debug 时如果用户想强制存到 `~/Downloads`,要不要支持
  `MIDSCENE_ZOOM_ASSETS_DIR` 绝对路径?倾向支持(单测 fixture 用)。
