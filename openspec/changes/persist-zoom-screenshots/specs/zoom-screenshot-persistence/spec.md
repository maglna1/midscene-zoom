## ADDED Requirements

### Requirement: 默认关闭,无副作用

系统在没有任何显式启用时,**必须**保持现状,不写任何文件,不在
`ZoomTrace` 中增加 `persistedAssetPath` 字段。当
`MIDSCENE_ZOOM_PERSIST_SCREENSHOTS` 未设置(为空或非真值),且
`IModelConfig.zoomConfig.persistScreenshots` 未设,`AiLocateElementWithZoom`
options 的 `persistScreenshots` 也未设时,行为**必须**与默认
`AiLocateElement` 完全一致。

#### Scenario: 无任何触发条件时不落盘

- **WHEN** `MIDSCENE_ZOOM_PERSIST_SCREENSHOTS` 未设置
  且 `modelRuntime.modelConfig.zoomConfig.persistScreenshots` 未设
  且 `AiLocateElementWithZoom(...)` 调用时未传 `persistScreenshots`
- **THEN** 系统**必须**不创建任何持久化目录、不写任何 PNG、不写
  `manifest.json`,且返回值 `zoomTrace.cropRects[].persistedAssetPath`
  **必须**为 `undefined`

### Requirement: 触发优先级明确

系统**必须**按以下顺序解析是否启用持久化,命中即停:

1. `AiLocateElementWithZoom(opts, ...)`.`opts.persistScreenshots`
2. `modelRuntime.modelConfig.zoomConfig.persistScreenshots`
3. env `MIDSCENE_ZOOM_PERSIST_SCREENSHOTS`,真值解析为 `true`(`true`
   / `1`;其他值均为 `false`,包括空字符串与未设置)。

#### Scenario: opts 优先于 env

- **WHEN** `opts.persistScreenshots === false`,
  `modelConfig.zoomConfig.persistScreenshots === true`,env
  `MIDSCENE_ZOOM_PERSIST_SCREENSHOTS=true`
- **THEN** 系统**必须**不落盘(opts 优先级最高)

#### Scenario: config 优先于 env

- **WHEN** opts 未传 `persistScreenshots`,
  `modelConfig.zoomConfig.persistScreenshots === false`,env
  `MIDSCENE_ZOOM_PERSIST_SCREENSHOTS=true`
- **THEN** 系统**必须**不落盘(config 优先于 env)

#### Scenario: env 兜底

- **WHEN** opts 未传,`zoomConfig.persistScreenshots` 未设,
  env `MIDSCENE_ZOOM_PERSIST_SCREENSHOTS=1`
- **THEN** 系统**必须**启用持久化(数字 `1` 视为真)

### Requirement: 持久化范围 —— 与算法 stage 对齐

启用后,系统**必须**为每次 `AiLocateElementWithZoom` 调用落盘以下
stage 产生、实际发送给 LLM 的图片(PNG):

- **`prezoomPatches`** 内层每次裁剪(对应 `patch` stage),
  ZoomClick 的 `patchSize × patchSize` 网格每个 cell 一张。
- **`runZoomClick` 迭代 cropByCenter** 每轮(对应 `crop` stage)
- **`runUiZoomer` `S <= gatingThreshold` 分支后那次 cropByCenter**
  (对应 `refine` stage)

系统**不得**落盘:

- 原图 `context.screenshot.base64`(已经随 dump 保存)
- LLM 响应 / `usage` / `samples`(本来就在 dump 里)
- `runZoomClick` 第一次 "直接"全图调用前没有裁剪的图

#### Scenario: ZoomClick 落盘张数

- **WHEN** `strategy === 'zoomclick'` 且 `patchSize=2`,`inDepth=3`
- **THEN** 一次完整调用**必须**产生 `2×2 = 4` 张 `patch` PNG +
  `3` 张 `crop` PNG = 共 `7` 张(若 `inDepth=2` 则为 `5` 张)

#### Scenario: UI-Zoomer 投票胜出时不落盘

- **WHEN** `strategy === 'uizoomer'` 且 `S > gatingThreshold`
  (投票胜出,未走裁剪分支)
- **THEN** 系统**必须**不落盘 `refine` PNG(投票本身没新图)

#### Scenario: UI-Zoomer 走回退分支时落 1 张

- **WHEN** `strategy === 'uizoomer'` 且 `S <= gatingThreshold`
- **THEN** 系统**必须**落盘唯一一张 `refine` PNG(对应
  `gaussianCropBox` 后的 `cropByCenter`)

### Requirement: 路径布局 —— 按调用切分

启用后,系统**必须**在 `dirname(reportPath) / zoom / <callId> /`
目录下组织文件:

```
zoom/<callId>/
├── <stage>[_patch_<r>_<c>]_<depth2>_<w>x<h>.png
├── <stage>...
└── manifest.json
```

- `<callId>` 在每次 `AiLocateElementWithZoom` 调用入口处
  `randomUUID()` 生成,保证同一进程并发 locate 不串。
- 文件名 `<depth>` 必须 zero-pad(2 位)以保字典序对应执行顺序。
- `manifest.json` 文件名固定,内容是 `ZoomTrace.cropRects` 对应的
  sidecar 元数据数组(见 Requirement: sidecar 元数据)。

#### Scenario: 目录布局

- **WHEN** 一次 `zoomclick` 调用 `patchSize=2`,`inDepth=2`
  启用持久化,`reportPath = /tmp/run.json`
- **THEN** 系统**必须**创建
  `/tmp/zoom/<callId>/01_patch_0_0_<w>x<h>.png` 等共 `5` 张 PNG +
  `/tmp/zoom/<callId>/manifest.json`

#### Scenario: 并发 UUID 不串

- **WHEN** 同一进程同时并发两次 `AiLocateElementWithZoom` 调用,
  都启用持久化
- **THEN** 两次调用的 `callId` **必须**互不相同,且各自目录下的文件
  **必须**互不污染

### Requirement: 侧车 manifest 与 trace 关联

启用后,系统**必须**为落盘的每个 crop 在两个地方同时留下 trace:

1. 磁盘文件:<stage>_<depth>_<w>x<h>.png
2. 返回值 `ZoomTrace.cropRects[i]` 增加 `persistedAssetPath?: string`,
   **必须**是相对 `reportPath` 目录(`./zoom/<callId>/<file>.png`)
- `manifest.json` 内容**必须**是与 `cropRects` 同长度、同顺序的数组,
  每个 entry 至少包含 `file`、`stage`、`depth`、`sourceRect`、
  `scaledSize`。

#### Scenario: persistedAssetPath 与磁盘对齐

- **WHEN** 一次 `runZoomClick` 调用产生 5 个 crops
- **THEN** 返回的 `cropRects[0].persistedAssetPath` **必须**指向
  对应磁盘文件,`manifest.json` 的 `cropRects[0].file` 必须与之同名,
  且 `cropRects.length === manifest.cropRects.length`

#### Scenario: 历史 dump 兼容

- **WHEN** 旧 dump 文件(没有 `persistedAssetPath` 字段)被读取
- **THEN** 反序列化**必须**保持成功,该字段为 `undefined`,
  不应引发新增字段告警(forward-compatible)

### Requirement: 失败容错

落盘写入(包含 `mkdir` / `writeFile`)出错时,系统**必须**:

- `try/catch` 吞掉异常,允许 `Service.locate` 继续以原
  `LocateResult` 返回,**不**抛错。
- 通过 `getDebug('ai:zoom')` 输出一次性 warning,内容含 `callId` 与
  错误摘要。
- `cropRects[i].persistedAssetPath` **必须**为 `undefined`
  (失败的 crop 不留半截)。

#### Scenario: 只读目录不让 locate 失败

- **WHEN** 落盘目录只读(`/root/zoom/<callId>`)写入抛 `EACCES`
- **THEN** `locate()` 调用**必须**正常返回 bbox;`getDebug('ai:zoom')`
  **必须**至少出现一次包含该 callId 的 warning

### Requirement: assetsRoot 来自报告 dump 路径

`assetsRoot` 必须由以下顺序决定,命中即停:

1. `AiLocateElementWithZoom` opts `assetsRoot`(可选,留给 SDK 注入)
2. `dirname(reportPath)`,其中 `reportPath` 从
   `taskInfo.dumpPath` / 现有 dump 系统读取
3. env `MIDSCENE_ZOOM_ASSETS_DIR`(绝对路径)

若 `assetsRoot` 为相对路径,**必须** `path.resolve()` 后再写入,
避免 cwd 漂移。

#### Scenario: 报告 dump 路径未初始化时回退 env

- **WHEN** 测试代码直接调 `AiLocateElementWithZoom`,
  没经过 `Service.locate`,env `MIDSCENE_ZOOM_ASSETS_DIR=/tmp/m`
- **THEN** 系统**必须**把 PNG 写到 `/tmp/m/zoom/<callId>/` 下

### Requirement: 解析层 env 常量与配置字段

系统**必须**:

- 在 `packages/shared/src/env/constants.ts` 新增
  `MIDSCENE_ZOOM_PERSIST_SCREENSHOTS` 字符串常量,并加入
  `MODEL_ENV_KEYS` 与 `ZOOM_CONFIG_KEYS`。
- 在 `packages/shared/src/env/types.ts` 的 `IZoomConfig` 接口增加
  `persistScreenshots?: boolean`。
- 在 `packages/shared/src/env/parse-model-config.ts` 实现真值解析:
  `'true'` / `'1'` → `true`,其他 → 不写入(默认 `undefined`)。

#### Scenario: 真值解析

- **WHEN** env `MIDSCENE_ZOOM_PERSIST_SCREENSHOTS` 设为 `'1'`
- **THEN** `parseOpenaiSdkConfig` 返回的 `IModelConfig.zoomConfig`
  **必须**包含 `persistScreenshots: true`

#### Scenario: 假值解析

- **WHEN** env `MIDSCENE_ZOOM_PERSIST_SCREENSHOTS` 设为 `'false'`
- **THEN** `IModelConfig.zoomConfig.persistScreenshots` **必须**
  为 `undefined`(默认行为,等于关闭)
