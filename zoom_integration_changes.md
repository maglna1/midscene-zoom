# Zoom 集成改动说明

> 目标：把 `ui_zoomer` / `zoom_click` 这类"测试时放大再定位"的范式以可选项的形式接进 midscene 的 grounding 流程。
> 设计参考：`zoom_integration_plan.md`。
> 默认行为完全不变（`zoomStrategy = 'off'` 时与原 `AiLocateElement` 一致），开启 zoom 后才会触发额外的 LLM 调用 + 图像裁剪。

---

## 1. 改动总览

| # | 文件 | 类型 | 说明 |
|---|---|---|---|
| 1 | `midscene/packages/shared/src/img/transform.ts` | 编辑 | 新增 `cropByCenter(base64, center, size, scale?)` |
| 2 | `midscene/packages/shared/src/img/index.ts` | 编辑 | 导出 `cropByCenter` |
| 3 | `midscene/packages/shared/src/env/types.ts` | 编辑 | 新增 `TZoomStrategy`、`IZoomConfig`；`IModelConfig` 加 `zoomStrategy?` / `zoomConfig?`；新增 env 常量 `MIDSCENE_ZOOM_STRATEGY` / `MIDSCENE_ZOOM_CONFIG_JSON` |
| 4 | `midscene/packages/shared/src/env/constants.ts` | 编辑 | `IModelConfigKeys` 加 `zoomStrategy` / `zoomConfig` 字段；3 个 KEYS 表都补上 |
| 5 | `midscene/packages/shared/src/env/parse-model-config.ts` | 编辑 | `parseOpenaiSdkConfig` 解析 `zoomStrategy` + `zoomConfig`；新增 `parseZoomStrategy` 校验函数 |
| 6 | `midscene/packages/core/src/ai-model/service-caller/index.ts` | 编辑 | `callAIWithObjectResponse` 增加 `n` / `temperature` / `logprobs` / `topLogprobs` 选项，返回 `samples?`；新增内部 `callAISamples` 走多采样路径 |
| 7 | `midscene/packages/core/src/ai-model/inspect-zoom.ts` | **新建** | 核心实现：`runZoomClick` / `runUiZoomer` / `AiLocateElementWithZoom` + 工具函数（`voteBbox` / `spatialConsensus` / `gaussianCropBox` / `iou` / `rectCenter`） |
| 8 | `midscene/packages/core/src/ai-model/index.ts` | 编辑 | 导出 `AiLocateElementWithZoom`、相关类型与默认值 |
| 9 | `midscene/packages/core/src/types.ts` | 编辑 | `ServiceTaskInfo` 增加 `zoomTrace?` 字段（结构化定义，避免类型循环） |
| 10 | `midscene/packages/core/src/service/index.ts` | 编辑 | `Service.locate` 用 `AiLocateElementWithZoom` 替换 `AiLocateElement`，把 `zoomTrace` 写入 `taskInfo` |
| 11 | `midscene/packages/core/tests/unit-test/inspect-zoom.test.ts` | **新建** | 纯函数单测：`iou` / `rectCenter` / `spatialConsensus` / `voteBbox` / `gaussianCropBox` / `resolveZoomStrategy` |

---

## 2. 详细改动

### 2.1 `packages/shared/src/img/transform.ts` & `index.ts`
**为什么改**：plan 第 3 节列出现有可用能力时指出缺少 `cropByCenter` 工具。ZoomClick 的迭代缩小核心就是"以某个点为中心裁出正方形"，自带的 `cropByRect` 无法直接表达。

**做了什么**：
- 新增 `cropByCenter(imageBase64, center, size, scale?)`。
  - 接受 base64 图、中心点 `(x, y)`、边长 `size`、可选放大倍数 `scale`。
  - 用 `imageInfoOfBase64` 读真实尺寸做边界裁剪（避免 center 越界时崩）。
  - 内部委托 `cropByRect` 裁剪，可选 `scaleImage` 放大。
  - 返回 `{ rect, width, height, imageBase64 }` —— `rect` 是裁剪框在**原图**坐标中的位置（裁剪后可能被边界裁掉一边）。
- `index.ts` 加 `cropByCenter` 的 re-export。

### 2.2 `packages/shared/src/env/types.ts`
**为什么改**：plan 第 4.2 节要求引入 `zoomStrategy` 配置字段，并支持 env 兜底。这里集中定义字符串常量、字面量类型、配置对象类型，避免散落到各模块。

**做了什么**：
- 新增 env 字符串常量：
  - `MIDSCENE_ZOOM_STRATEGY`（如 `off` / `zoomclick` / `uizoomer` / `auto`）
  - `MIDSCENE_ZOOM_CONFIG_JSON`（JSON 字符串，传给 `zoomConfig`）
- 新增类型 `TZoomStrategy = 'off' | 'zoomclick' | 'uizoomer' | 'auto'`，配套校验数组 `ZOOM_STRATEGY_VALUES`。
- 新增 `IZoomConfig` 接口，集中放两个算法的可调参数（`numSamples` / `gatingThreshold` / `sigmaScale` / `minCropSize` / `inDepth` / `inRatio` / `patchSize` / `prezoomPxThresh` / `scale`），全部 optional，缺省走默认值。
- `IModelConfig` 增加两个可选字段：`zoomStrategy?: TZoomStrategy`、`zoomConfig?: IZoomConfig`。
- 把两个新 env 常量加进 `STRING_ENV_KEYS` 和 `MODEL_ENV_KEYS`。

### 2.3 `packages/shared/src/env/constants.ts`
**为什么改**：解析逻辑走 `IModelConfigKeys` 表驱动；新增字段需要补到所有 KEYS 表。

**做了什么**：
- `IModelConfigKeys` 接口加 `zoomStrategy: string; zoomConfig: string;`。
- `INSIGHT_MODEL_CONFIG_KEYS` / `PLANNING_MODEL_CONFIG_KEYS` / `DEFAULT_MODEL_CONFIG_KEYS` / `DEFAULT_MODEL_CONFIG_KEYS_LEGACY` 四个表都补上 `zoomStrategy: MIDSCENE_ZOOM_STRATEGY, zoomConfig: MIDSCENE_ZOOM_CONFIG_JSON`。zoom 是 per-locate 的概念而非 per-intent，所以用同一个 env key。

### 2.4 `packages/shared/src/env/parse-model-config.ts`
**为什么改**：让 `agent.modelConfig()` / `overrideAIConfig()` / env 三种来源的 `MIDSCENE_ZOOM_STRATEGY` 字符串和 `MIDSCENE_ZOOM_CONFIG_JSON` JSON 自动落到 `IModelConfig` 字段上。

**做了什么**：
- 新增 `parseZoomStrategy(rawValue)`：trim + lowercase，命中 `ZOOM_STRATEGY_VALUES` 才返回，否则 throw。
- `parseOpenaiSdkConfig` 末尾把 `zoomStrategy` 和 `zoomConfig` 写入返回的 `IModelConfig`。`zoomConfig` 走既有的 `parseJson` 助手。

### 2.5 `packages/core/src/ai-model/service-caller/index.ts`
**为什么改**：plan 第 5.2 节要求 `callAIWithObjectResponse` 支持 `n > 1` + `logprobs` + 任意 `temperature`，返回 `samples?` 数组。这是 UI-Zoomer 多次采样的硬性依赖。

**做了什么**（只加参数，不动默认）：
- `callAIWithObjectResponse` 新选项：`n?`、`temperature?`、`logprobs?`、`topLogprobs?`。
- 当 `n > 1` 或 `logprobs === true` 时，走**新增的内部函数 `callAISamples`**，不走 `callAI`（`callAI` 不会修改，避免影响既有 streaming / retry 路径）。
- 返回类型增加 `samples?: Array<{ content, contentString, avgLogprob? }>`：每个采样都过 `adapter.jsonParser` 单独解析成对象。首样本同时作为 `content` 返回。
- `callAISamples` 内部：
  - 复用 `createChatClient` + `resolveEffectiveTimeoutMs` + `buildRequestAbortSignal`。
  - 把 `n` / `logprobs` / `top_logprobs` 拼到 `requestConfig`（temperature 走 `userConfig.temperature`）。
  - 复用既有的 retry 循环（`modelConfig.retryCount` / `retryInterval`）。
  - 从 `choices[i]` 取 `message.content` 和 `logprobs.content[].logprob`，算 `avg_logprob = mean(logprobs)`。
  - 汇总 `usage`（prompt / completion / total / cached_input / request_id / model_name 等）。
- 全部新增字段在「所有 options 都未设」时维持完全原行为：仍然走原 `callAI` 路径，`content` / `usage` / `reasoning_content` 与改造前一致。

### 2.6 `packages/core/src/ai-model/inspect-zoom.ts`（新文件）
**为什么改**：plan 第 5.3 / 6.3 节定义了 `runZoomClick` 和 `runUiZoomer` 的算法骨架。集中放在一个文件里方便阅读，也方便测试时只 import 纯函数。

**做了什么**：

#### 公共类型
- `ZoomTrace`：plan 第 4.3 节要求；含 `strategy / attempts / gatingScore / usedZoom / cropRects / warning`。
- `ZoomCropRect`：`Rect + { depth, scaledWidth, scaledHeight }`。
- `ZoomLocateResult = LocateResult & { zoomTrace }`。
- `ZoomClickConfig` / `UiZoomerConfig`：所有可调参数 optional，缺省走 `ZOOM_CLICK_DEFAULTS` / `UI_ZOOMER_DEFAULTS`（plan 第 8 节推荐值：`inDepth=3, inRatio=0.5, minCropSize=768, patchSize=2, prezoomPxThresh=50, scale=2` / `numSamples=8, gatingThreshold=1.5, sigmaScale=3.5, minCropSize=512, scale=2`）。

#### 纯函数（导出供单测）
- `iou(a, b)`：标准 1-based 像素框 IoU。
- `rectCenter(rect)` / `bboxCenter(bbox)`：几何中心。
- `spatialConsensus(boxes)`：plan §5.3 公式 C_spatial = mean pairwise IoU。
- `voteBbox(samples)`：plan §5.1 Step 3 —— 按 IoU > 0.5 分组，取最大组，并列时按组内 `exp(avgLogprob)` 总和排序。
- `gaussianCropBox(samples, shotSize, sigmaScale, minCropSize)`：plan §5.3 `gaussianCropBox`：
  1. 取到中位中心最近的 75% 样本（密度滤波）
  2. `varInter = var(centers)`，`varIntra = mean((sizes/4)²)`
  3. `sigma = sqrt(varInter + varIntra)`（每轴）
  4. `radius = sigmaScale * sigma`（像素）
  5. 中心取滤波后均值
  6. 边界裁到 `shotSize`，并保证 `>= minCropSize` 像素

#### `runZoomClick`
1. 全图调用 `AiLocateElement`（= 第一段「直接」预测）
2. 把图分 `patchSize×patchSize`（默认 2×2）网格，对每格再调一次 `AiLocateElement`，把每格中心点换算回原图坐标
3. 选中心：
   - 有 direct.rect：用其中心；若与最近 patch 中心距离 > `prezoomPxThresh`，改用最近 patch 的中心
   - direct 无结果但有 patch：用第一个 patch 的中心
   - 都没有：throw（符合 AGENTS.md 错误就抛的原则）
4. 迭代 `inDepth` 次（默认 3）：
   - `side = max(minCropSize, shortSide * inRatio^depth)`
   - `cropByCenter(原图, center, side, scale)`，把 `searchConfig.mapping` 设为 `{offset: cropRect.left/top, scale}`，让 `AiLocateElement` 返回的 rect 仍是**原图坐标**
   - 拿 refine 结果的中心 → 加上 crop 偏移 → 得到下一轮原图坐标中心
   - 任何一轮没有 rect 就 break，保留上一轮中心
5. 累计 `usage` 和 `cropRects`，把最后一次结果包成 `ZoomLocateResult` 返回

#### `runUiZoomer`
1. 用 `buildLocateMessages` 复用 `prepareModelImage` + `systemPromptToLocateElement` + `findElementPrompt`，得到 prepared image、preparedSize、contentSize、messages。
2. 调 `callAIWithObjectResponse(messages, runtime, { n: 8, temperature: 0.9, logprobs: true, jsonParserSource: 'locate' })`，拿到 8 个 `samples`。
3. 对每个 sample 用 `resultAdapter.adaptElementLocateResultToPixelBbox` 转成 pixel bbox（与既有 `genericLocate` 同源），丢掉解析失败的。
4. 全失败 → throw。
5. `S = spatialConsensus(bboxes) + mean(exp(avgLogprob))`。
6. `S > gatingThreshold`（默认 1.5）：`voteBbox` → `pixelBboxToRect` → `generateElementByRect` → 直接返回，`usedZoom = false`。
7. 否则：`gaussianCropBox` → `cropByCenter`（带 scale）→ 用 `searchConfig` 调一次 `AiLocateElement` 做 refine → 把结果（已经是原图坐标）连同 `cropRects` 返回，`usedZoom = true`，并把 `gatingScore = S` 写进 trace。
8. 累计 `usage`（采样 + refine 两段）。

#### `AiLocateElementWithZoom`（公共入口）
- `resolveZoomStrategy(opts, modelConfig)` 解析优先级（plan §4.2）：`opts.zoomStrategy` > `modelConfig.zoomStrategy` > `MIDSCENE_ZOOM_STRATEGY` env > `'off'`。
- `resolveAutoStrategy`：plan §4.2 'auto' 策略 —— 优先 zoomclick（不依赖 logprobs），需要 uizoomer 必须显式指定。
- `strategy === 'off'`：直接 `AiLocateElement`，返回 `{ ...base, zoomTrace: { strategy: 'off', attempts: 1, usedZoom: false } }`。**这是默认行为，完全等价于改造前**。
- 其他值：dispatch 到 `runZoomClick` / `runUiZoomer`。

### 2.7 `packages/core/src/ai-model/index.ts`
**为什么改**：让上层 SDK（`@midscene/web`、agent 等）能 import `AiLocateElementWithZoom` 跟配置。

**做了什么**：从 `./inspect-zoom` 导出 `AiLocateElementWithZoom`、类型 `ZoomTrace` / `ZoomLocateResult` / `ZoomClickConfig` / `UiZoomerConfig` / `AiLocateElementWithZoomOptions`，以及两个默认值常量 `ZOOM_CLICK_DEFAULTS` / `UI_ZOOMER_DEFAULTS`。

### 2.8 `packages/core/src/types.ts`
**为什么改**：plan §4.3 末尾要求 `zoomTrace` 透传到 `ReportActionDump`。`ServiceTaskInfo` 是 dump 序列化的核心结构。

**做了什么**：
- `ServiceTaskInfo` 增加 `zoomTrace?` 字段。**结构化内联**定义（不 import `ZoomTrace`）来避免 `types.ts` 与 `inspect-zoom.ts` 的类型循环。
- 字段未设置时（`strategy === 'off'`）不会进 dump，所以历史 report 文件**完全不受影响**（与 AGENTS.md 关于 dump 序列化格式的约束一致 —— 新字段 optional，向前兼容）。

### 2.9 `packages/core/src/service/index.ts`
**为什么改**：plan 第 5.2 节明确要求把 `service/index.ts:147`（实际是新位置 111-118）的 `AiLocateElement` 换成 `AiLocateElementWithZoom`，并把 `zoomTrace` 写进 `taskInfo`。

**做了什么**：
- `import` 改加 `AiLocateElementWithZoom`。
- `locate()` 里把 `AiLocateElement(...)` 改成 `AiLocateElementWithZoom(...)`，destructure 出 `zoomTrace`。
- `taskInfo` 拼装时加 `...(zoomTrace && zoomTrace.strategy !== 'off' ? { zoomTrace } : {})` —— 默认情况下不进 dump，开了 zoom 才会进。
- 不动 `resolveLocateSearchArea` 里的 `AiLocateElement`：deep-locate 第一遍是找 search area，不在 zoom 范围（避免无谓的多采样开销）。

### 2.10 `packages/core/tests/unit-test/inspect-zoom.test.ts`（新文件）
**为什么改**：plan §10 推荐先给纯函数写单元测试。

**做了什么**（不依赖 LLM / 真实图片，可本地直接跑）：
- `iou`：相同框、分离框、部分重叠
- `rectCenter`：几何中心
- `spatialConsensus`：单框、混合 IoU
- `voteBbox`：空数组抛错、组大小优先、并列时按置信度
- `gaussianCropBox`：空数组抛错、夹紧到图片边界、`minCropSize` 强制、分散样本
- `resolveZoomStrategy`：默认 'off'、opts 优先、modelConfig 兜底

---

## 3. 默认行为兼容性

- `zoomStrategy` 字段在 `IModelConfig` 是 optional；`MIDSCENE_ZOOM_STRATEGY` env 不设时不会被解析。
- `parseZoomStrategy` 在没有 env / opts 时返回 `undefined`，所以 `IModelConfig.zoomStrategy` 不写入。
- `AiLocateElementWithZoom` 在 `resolveZoomStrategy(...) === 'off'` 时**完全转发**到 `AiLocateElement`，返回结构只在末尾多一个 `zoomTrace: { strategy: 'off', attempts: 1, usedZoom: false }`。
- `callAIWithObjectResponse` 在没传 `n` / `logprobs` 时**走原 `callAI` 路径**，代码逻辑与改造前一致。
- `Service.locate` 只在 `strategy !== 'off'` 时把 `zoomTrace` 写进 `taskInfo`，老的 report dump 文件不受影响。

回滚方案：把 `service/index.ts` 的 `AiLocateElementWithZoom` 调回 `AiLocateElement`、删除 `inspect-zoom.ts` 即可，零数据迁移。

---

## 4. 后续 TODO（未做，按 plan 后续 day 推进）

- 实际接 `agent.aiLocate` 层 options 透传（plan §4.2 第 1 优先级，目前在 `IModelConfig` / env 上提供）
- 双语文档（`apps/site/docs/{en,zh}/...`）
- AI 集成测试（需要 `MIDSCENE_MODEL_BASE_URL`）
- web playground 跑 e2e 对比
- `callAISamples` 的 `reasoning_content` 取自首个有内容的 choice（多采样场景下没有合并语义，目前够用）
