# Midscene 集成 UI-Zoomer / ZoomClick 选区放大方案

> 设计文档 · 目标:把"测试时放大-再定位"的范式引入 midscene 的 grounding 流程,提升小目标、密集布局场景的点击/定位准确率。
> 范围:`midscene/packages/core`(`AiLocateElement` 所在链路),所有 platform(web / android / ios / computer)自动受益。
> 参考实现:`zoom_test_project/ui_zoomer_test_project/UI-Zoomer`、`zoom_test_project/zoom_click_test_project/ZoomClick`。

---

## 1. 背景与动机

midscene 当前的 grounding(`AiLocateElement`)是**单次调用 + 全图**的模式:把整张截图丢给 VLM,让模型直接吐 bbox。在 4K 高分辨率、密集小图标、专业桌面应用上,这种模式受限于:

- VLM 的有效视觉 token 数固定,小目标在 downsample 后信息丢失
- 单次 greedy 预测没有"自我怀疑"机制,模型一旦偏向错误区域,无法回退
- 没有针对小目标的空间分辨率增强

两条参考实现都以 **training-free + test-time compute** 的方式缓解上述问题,适合直接移植到 midscene 这种 agent 框架里。

---

## 2. 两种参考算法对比

| 维度 | UI-Zoomer | ZoomClick |
|---|---|---|
| 论文 | arXiv:2604.14113 (Tang et al., 2026) | arXiv:2512.05941 (Jiang et al., 2025) |
| 触发 | 多次采样 → 计算 `S = spatial_consensus + avg_token_logprob` → 阈值门控 | 2×2 patch 预预测,候选点最近距离 `< prezoom_px_thresh` 则进入 zoom |
| 裁剪尺寸 | **自适应**:Inter-variance + Intra-variance → Gaussian radius × `sigma_scale` | **固定**:每次按 `in_ratio`(0.5)缩小,迭代 `in_depth` 次,下限 `min_crop_size` |
| 采样 | `temperature=0.9`,`k=8` | `temperature=0`,确定性 |
| 后端依赖 | 必须支持 `n>1` + `logprobs=true` | 只支持单次输出即可 |
| 报告增益(ScreenSpot-Pro,Qwen2.5-VL-7B) | +13.4% | +15.1% 量级(论文报告) |

**集成难度上 ZoomClick 更轻**。本文档同时给出两条路径,推荐先用 ZoomClick 落地(依赖最少),再补 UI-Zoomer。

---

## 3. midscene 现有 grounding 架构

定位路径(`packages/core/src/ai-model/inspect.ts:146`):

```
service/index.ts:147 ── AiLocateElement
                          │
                          ├── build prompt (systemPromptToLocateElement + findElementPrompt)
                          ├── 若 searchConfig: 裁剪+2× 放大 (buildSearchAreaConfig, inspect.ts:65)
                          ├── 若 modelFamily === 'qwen2.5-vl': paddingToMatchBlockByBase64
                          ├── callAIWithObjectResponse (service-caller/index.ts:611)
                          ├── 解析 {bbox | errors}
                          └── adaptBboxToRect → generateElementByRect
```

已具备、可直接复用的能力:

- `cropByRect(base64, rect, isQwen?)` — `packages/shared/src/img/transform.ts`
- `scaleImage(base64, factor)` — 同上
- `expandSearchArea(rect, shotSize)` — `packages/core/src/common.ts`
- `adaptBboxToRect(bbox, ...)` — `packages/core/src/common.ts`
- `buildSearchAreaConfig` (裁 + 2× 放大) — `inspect.ts:65`

缺失的能力(集成时必须补):

- `callAIWithObjectResponse` 不支持 `n>1` / `logprobs` / `temperature`
- 没有 `cropByCenter(base64, center, size, scale?)` 工具
- 没有"基于预测不确定性自动 zoom"的 orchestrator

---

## 4. 集成总体方案

### 4.1 设计原则(摘自 `midscene/AGENTS.md`)

- 错误就 throw,不要静默 fallback 后返回空值
- 报告 dump 格式不要求向后兼容,可直接扩展
- 警告用 `getDebug(topic, { console: true })`,不要直接 `console.warn`
- 默认行为保持不变(zoom 关闭时,所有现有调用结果一致)

### 4.2 触发开关

引入 `zoomStrategy` 字段,值:

| 值 | 行为 |
|---|---|
| `'off'`(默认) | 完全走原 `AiLocateElement` 逻辑 |
| `'uizoomer'` | UI-Zoomer 流程 |
| `'zoomclick'` | ZoomClick 流程 |
| `'auto'` | 根据 `modelFamily` 和后端能力自动选(优先 ZoomClick,因为无 `logprobs` 依赖) |

读取优先级(从高到低):

1. `opts.zoomStrategy` — `aiLocate()` / `aiQuery()` 等 SDK 调用 options
2. `modelConfig.zoomStrategy` — 模型配置(`packages/shared/src/env`)
3. 环境变量 `MIDSCENE_ZOOM_STRATEGY`
4. 默认 `'off'`

### 4.3 整体调用链改动

```
service/index.ts:147
  └─ AiLocateElementWithZoom(新包装, 默认 off)
       ├─ strategy === 'off'        → AiLocateElement  (原行为)
       ├─ strategy === 'uizoomer'   → runUiZoomer      (新)
       └─ strategy === 'zoomclick'  → runZoomClick     (新)
```

返回结构保持与 `AiLocateElement` 一致,新增:

```ts
type ZoomTrace = {
  strategy: 'uizoomer' | 'zoomclick' | 'off';
  attempts: number;            // LLM 调用次数
  gatingScore?: number;         // UI-Zoomer S
  usedZoom: boolean;            // 是否真的进入 zoom
  cropRects?: Array<            // 历次裁剪区域(原图坐标)
    { left: number; top: number; width: number; height: number; depth: number }
  >;
};
```

`trace` 透传到 `taskInfo`(`service/index.ts:156`),最终写进 `ReportActionDump`。

---

## 5. UI-Zoomer 集成步骤

### 5.1 算法复述(对应 `UI-Zoomer/uizoomer.py:272`)

```
input: (instruction, screenshot, model)

Step 1  Global Sampling
        k=8 次, temperature=0.9, → 8 个 {bbox, confidence}
        confidence = exp(avg(token_logprob))

Step 2  Reliability Scoring
        C_spatial = mean(IoU(bbox_i, bbox_j))   for i != j
        avg_conf  = mean(confidence_i)
        S         = C_spatial + avg_conf

Step 3  Branch
        S > threshold (1.5) → 投票(IoU>0.5 视为同一组,取票数最多;并列取 conf 最高)
        else              → Gaussian crop → 裁剪 → 重新推理 → 坐标映射回原图
```

### 5.2 需要新增/修改的 TS 模块

| 文件 | 改动 |
|---|---|
| `packages/core/src/ai-model/service-caller/index.ts:611` | `callAIWithObjectResponse` 增加 `n?, temperature?, logprobs?` 参数;返回类型加 `samples?` |
| `packages/core/src/ai-model/inspect-zoom.ts`(新) | `runUiZoomer`, `runZoomClick`, `voteBbox`, `spatialConsensus`, `gaussianCropBox`, `cropByCenter` |
| `packages/shared/src/img/transform.ts` | 新增 `cropByCenter(base64, center, size, scale?)` |
| `packages/shared/src/env` | `IModelConfig` 加 `zoomStrategy?` + `zoomConfig?` |
| `packages/core/src/ai-model/inspect.ts` | 新增 `AiLocateElementWithZoom`(对外包装),`AiLocateElement` 不动 |
| `packages/core/src/service/index.ts:147` | 改用 `AiLocateElementWithZoom` 并把 `zoomTrace` 写入 `taskInfo` |

### 5.3 关键代码骨架

`service-caller/index.ts` — 扩展 `callAIWithObjectResponse`:

```ts
export async function callAIWithObjectResponse<T>(
  messages: ChatCompletionMessageParam[],
  modelConfig: IModelConfig,
  options?: {
    abortSignal?: AbortSignal;
    n?: number;                // 新增
    temperature?: number;      // 新增
    logprobs?: boolean;        // 新增
  },
): Promise<{
  content: T;
  usage?: AIUsageInfo;
  reasoning_content?: string;
  samples?: Array<{            // 新增
    content: T;
    logprob?: number;          // 平均 token logprob
  }>;
}> { ... }
```

`inspect-zoom.ts` — UI-Zoomer 主流程:

```ts
import { cropByRect, scaleImage } from '@midscene/shared/img';
import { callAIWithObjectResponse } from './service-caller';
import { AiLocateElement } from './inspect';
import type { Rect, UIContext } from '@/types';

export interface UiZoomerConfig {
  numSamples?: number;        // default 8
  gatingThreshold?: number;   // default 1.5
  sigmaScale?: number;        // default 3.5
  minCropSize?: number;       // default 512
  scale?: number;             // upscale before re-predict, default 2
}

export async function runUiZoomer(opts: {
  context: UIContext;
  targetElementDescription: string;
  modelConfig: IModelConfig;
  config?: UiZoomerConfig;
  abortSignal?: AbortSignal;
}): Promise<Awaited<ReturnType<typeof AiLocateElement>> & { zoomTrace: ZoomTrace }> {
  const cfg = {
    numSamples: 8, gatingThreshold: 1.5, sigmaScale: 3.5,
    minCropSize: 512, scale: 2, ...opts.config,
  };
  const { context, targetElementDescription, modelConfig, abortSignal } = opts;

  // ① k 次采样
  const prompt = buildLocatePrompt(targetElementDescription, modelConfig.modelFamily);
  const msgs = [/* system */, /* user with screenshot */];
  const res = await callAIWithObjectResponse<{ bbox: number[] }>(msgs, modelConfig, {
    abortSignal, n: cfg.numSamples, temperature: 0.9, logprobs: true,
  });

  const samples = (res.samples ?? []).filter(s => s.content?.bbox?.length === 4);
  if (samples.length === 0) {
    // 全空 → 抛错(符合 AGENTS.md 原则)
    throw new Error('UI-Zoomer: no valid bbox from any sample');
  }

  // ② 打分
  const normBoxes = samples.map(s =>
    s.content.bbox.map(v => v / 1000) // 视后端坐标空间归一,需与现有 adaptBboxToRect 保持一致
  );
  const cSpatial = spatialConsensus(normBoxes);
  const avgConf  = mean(samples.map(s => Math.exp(s.logprob ?? 0)));
  const S        = cSpatial + avgConf;
  const trace: ZoomTrace = {
    strategy: 'uizoomer', attempts: samples.length, gatingScore: S, usedZoom: false,
  };

  // ③ 分支
  if (S > cfg.gatingThreshold) {
    const best = voteBbox(samples, normBoxes); // 返回 { bbox, center }
    const rect = adaptBboxToRect(best.bbox, /* ... */);
    return { rect, parseResult: { elements: [generateElementByRect(rect, ...)] },
             rawResponse: JSON.stringify(samples), usage: res.usage,
             reasoning_content: undefined, zoomTrace: trace };
  }

  // ④ 自适应裁剪
  trace.usedZoom = true;
  const cropNorm = gaussianCropBox(
    samples, context.shotSize, cfg.sigmaScale, cfg.minCropSize,
  );
  const cropRect: Rect = {
    left:   cropNorm[0] * context.shotSize.width,
    top:    cropNorm[1] * context.shotSize.height,
    width:  (cropNorm[2] - cropNorm[0]) * context.shotSize.width,
    height: (cropNorm[3] - cropNorm[1]) * context.shotSize.height,
  };
  const cropped = await cropByRect(context.screenshot.base64, cropRect,
                                   modelConfig.modelFamily === 'qwen2.5-vl');
  const scaled  = await scaleImage(cropped.imageBase64, cfg.scale);

  // ⑤ 用裁剪后图重新预测(贪婪)
  trace.cropRects = [{ ...cropRect, width: scaled.width, height: scaled.height, depth: 1 }];
  const refined = await AiLocateElement({
    context: {
      ...context,
      screenshot: { base64: scaled.imageBase64 },
      shotSize:   { width: scaled.width, height: scaled.height },
    },
    targetElementDescription,
    searchConfig: {
      rect: trace.cropRects[0], imageBase64: scaled.imageBase64,
      scale: cfg.scale, rawResponse: 'ui-zoomer adaptive crop',
    },
    modelConfig, abortSignal,
  });

  // ⑥ 把 refine 结果的 rect 映射回原图坐标
  const finalRect = mapRectToOriginal(refined.rect!, cropRect, scaled, /* ... */);
  return { ...refined, rect: finalRect, zoomTrace: trace };
}
```

辅助函数(均放在 `inspect-zoom.ts`):

```ts
function spatialConsensus(boxes: number[][]): number {
  if (boxes.length < 2) return 1;
  let sum = 0, n = 0;
  for (let i = 0; i < boxes.length; i++)
    for (let j = 0; j < boxes.length; j++)
      if (i !== j) { sum += iou(boxes[i], boxes[j]); n++; }
  return sum / n;
}

function gaussianCropBox(
  samples: Array<{ content: { bbox: number[] }; logprob?: number }>,
  shotSize: { width: number; height: number },
  sigmaScale: number,
  minCropSize: number,
): [number, number, number, number] {
  // 1) 密度滤波:保留到中位中心最近的 75%
  // 2) 群间方差 varInter = var(centers, axis=0)
  // 3) 群内方差 varIntra = mean((sizes / 4)^2, axis=0)
  // 4) sigmaTotal = sqrt(varInter + varIntra)
  // 5) radius = sigmaScale * sigmaTotal
  // 6) 边界 clip 后 min(max(crop, minCropSize), shotSize)
  // 7) 返回归一化 [x1, y1, x2, y2]
  ...
}
```

### 5.4 关键风险点

1. **`n>1` 与现有 OpenAI 兼容后端的兼容性** —— 多数自部署 vLLM 支持,但要走 `/v1/chat/completions` 而不是 `response_format=json_object` 路径,需要单独传 `logprobs=true` 并允许 `temperature>0`。
2. **坐标空间** —— UI-Zoomer 用归一化 [0,1],midscene 现在用 [0,1000] 或像素(取决于 `adaptBboxToRect` 内部),要在 `gaussianCropBox` 入口统一成同一单位。
3. **多次调用的 `usage` 累加** —— `usage.prompt_tokens / completion_tokens` 要把所有采样+refine 加起来,报告里才能正确计费。

---

## 6. ZoomClick 集成步骤

### 6.1 算法复述(对应 `ZoomClick/grounding/eval_sspro_zoomclick.py:386`)

```
input: (instruction, screenshot, model)

Pre-zoom (第一次):
  fullImage 预测 → point_a
  image 分成 patchSize×patchSize 网格,每格预测 → {point_i}
  若 min_distance(point_a, points) < prezoom_px_thresh → use point_a
  否则选最接近的 patch point

Iterative zoom-in (inDepth 次):
  center = 当前点
  crop_size = max(shotSize * inRatio^iter, minCropSize)
  裁剪 + 放大 + 重新预测 → 新 center
```

### 6.2 为什么 ZoomClick 更易落地

- 全程 `temperature=0` + `n=1`,**不需要改 `callAIWithObjectResponse` 的接口**
- 裁剪策略固定比例,没有方差分解,实现复杂度低
- 增益与 UI-Zoomer 接近,且对小图标(icon grounding)特别有效

### 6.3 关键代码骨架

```ts
export interface ZoomClickConfig {
  inDepth?: number;            // default 3
  inRatio?: number;            // default 0.5
  minCropSize?: number;        // default 768
  patchSize?: number;          // default 2 (2x2 grid)
  prezoomPxThresh?: number;    // default 50
  scale?: number;              // upscale factor, default 2
}

export async function runZoomClick(opts: {
  context: UIContext;
  targetElementDescription: string;
  modelConfig: IModelConfig;
  config?: ZoomClickConfig;
  abortSignal?: AbortSignal;
}): Promise<...> {
  const cfg = { inDepth: 3, inRatio: 0.5, minCropSize: 768,
                patchSize: 2, prezoomPxThresh: 50, scale: 2, ...opts.config };

  let attempts = 0;
  const trace: ZoomTrace = { strategy: 'zoomclick', attempts: 0, usedZoom: true };
  const cropRects: Array<{ ... depth: number }> = [];

  // ① pre-zoom: 全图 + 2x2 patch
  const direct = await locateOnImage(
    opts.context, opts.targetElementDescription, opts.modelConfig, opts.abortSignal,
  );
  attempts++;
  const patches = await prezoomPatches(
    opts.context, opts.targetElementDescription,
    cfg.patchSize, opts.modelConfig, opts.abortSignal,
  );
  attempts += patches.length;

  let center: { x: number; y: number };
  if (direct.rect) {
    center = rectCenter(direct.rect);
    if (patches.length > 0) {
      const minDist = Math.min(...patches.map(p => dist(p.point, center)));
      if (minDist > cfg.prezoomPxThresh) {
        // 全图预测不可信,改用最近的 patch 中心
        center = nearestPatch(patches, center).point;
      }
    }
  } else if (patches.length > 0) {
    center = patches[0].point;
  } else {
    throw new Error('ZoomClick: prezoom produced no candidate');
  }

  // ② 迭代缩小
  let currentRect: Rect | undefined;
  for (let depth = 1; depth <= cfg.inDepth; depth++) {
    const side = Math.max(
      cfg.minCropSize,
      Math.min(opts.context.shotSize.width, opts.context.shotSize.height) *
        Math.pow(cfg.inRatio, depth),
    );
    const { imageBase64, rect } = await cropByCenter(
      opts.context.screenshot.base64, center, side, cfg.scale,
    );
    currentRect = rect;
    cropRects.push({ ...rect, depth });
    trace.attempts++;

    const r = await locateOnImage(
      { ...opts.context, screenshot: { base64: imageBase64 },
        shotSize: { width: rect.width, height: rect.height } },
      opts.targetElementDescription, opts.modelConfig, opts.abortSignal,
    );
    attempts++;
    if (!r.rect) break;

    // 把 refine 后的中心映射回原图
    const newCenterInCrop = rectCenter(r.rect);
    center = {
      x: rect.left + newCenterInCrop.x,
      y: rect.top  + newCenterInCrop.y,
    };
  }

  trace.cropRects = cropRects;
  trace.attempts = attempts;
  // 最终一次 locateOnImage 的结果(已在原图坐标)作为返回值
  ...
}
```

辅助:

```ts
async function prezoomPatches(
  context, desc, grid, modelConfig, abortSignal,
): Promise<Array<{ point: { x: number; y: number }; patch: Rect }>> {
  const cellW = context.shotSize.width  / grid;
  const cellH = context.shotSize.height / grid;
  const out: Array<{ point: { x: number; y: number }; patch: Rect }> = [];
  for (let r = 0; r < grid; r++) {
    for (let c = 0; c < grid; c++) {
      const patch: Rect = { left: c*cellW, top: r*cellH, width: cellW, height: cellH };
      const { imageBase64 } = await cropByRect(context.screenshot.base64, patch,
        modelConfig.modelFamily === 'qwen2.5-vl');
      const res = await locateOnImage(
        { ...context, screenshot: { base64: imageBase64 },
          shotSize: { width: cellW, height: cellH } },
        desc, modelConfig, abortSignal,
      );
      if (res.rect) {
        out.push({
          point: { x: patch.left + rectCenter(res.rect).x,
                   y: patch.top  + rectCenter(res.rect).y },
          patch,
        });
      }
    }
  }
  return out;
}
```

---

## 7. 完整修改清单(按文件)

### 7.1 必须改

| 路径 | 动作 | 说明 |
|---|---|---|
| `packages/core/src/ai-model/service-caller/index.ts` | 编辑 | `callAIWithObjectResponse` 支持 `n` / `temperature` / `logprobs`,返回 `samples?` |
| `packages/core/src/ai-model/inspect-zoom.ts` | 新建 | 包含 `runUiZoomer`、`runZoomClick`、`voteBbox`、`spatialConsensus`、`gaussianCropBox`、`cropByCenter` |
| `packages/core/src/ai-model/inspect.ts` | 编辑 | 新增 `AiLocateElementWithZoom` wrapper,导出 |
| `packages/core/src/ai-model/index.ts` | 编辑 | 导出 `AiLocateElementWithZoom` |
| `packages/core/src/service/index.ts:147` | 编辑 | 改用 `AiLocateElementWithZoom`,把 `zoomTrace` 拼到 `taskInfo` |
| `packages/shared/src/img/transform.ts` | 编辑 | 新增 `cropByCenter(base64, center, size, scale?)` |
| `packages/shared/src/env` | 编辑 | `IModelConfig` 加 `zoomStrategy?` / `zoomConfig?`;env 增加 `MIDSCENE_ZOOM_STRATEGY` |

### 7.2 可选改(影响小但建议一并做)

| 路径 | 动作 | 说明 |
|---|---|---|
| `packages/core/tests/ai/llm-inspect.test.ts` | 编辑 | 新增 `AiLocateElementWithZoom` 的 AI test(需要 `MIDSCENE_MODEL_BASE_URL`) |
| `packages/shared/src/types` | 编辑 | `ReportActionDump` 加 `zoomTrace?` 字段 |
| `apps/site/docs/en/blog*`、`apps/site/docs/zh/blog*` | 编辑(双语) | 写一篇 blog 介绍 zoom 能力;遵循 `apps/site/agents.md` 术语规则 |
| `packages/core/src/ai-model/prompt/llm-locator.ts` | 不动 | 现有 prompt 复用即可 |

### 7.3 改动影响面评估

- `callAIWithObjectResponse` 是高频共享函数,**默认参数必须保持向后兼容**:`n` 默认 1,`temperature` 默认 undefined(由后端 default 决定),`logprobs` 默认 false。
- `AiLocateElement` 内部**不动**,所有改动只在外层 wrapper,保证现有 test 与 e2e 不回归。
- `service/index.ts:147` 改动后需要 `pnpm run lint` + `npx nx test core` 验证。

---

## 8. 配置项默认值建议

```ts
const ZOOM_DEFAULTS = {
  uizoomer: {
    numSamples: 8,           // k
    gatingThreshold: 1.5,    // S 阈值
    sigmaScale: 3.5,         // 裁剪半径乘数
    minCropSize: 512,        // px
    scale: 2,                // refine 时的放大倍数
  },
  zoomclick: {
    inDepth: 3,              // 迭代次数
    inRatio: 0.5,            // 每次缩小比例
    minCropSize: 768,        // px
    patchSize: 2,            // pre-zoom 网格
    prezoomPxThresh: 50,     // px
    scale: 2,
  },
};
```

调用方覆盖:

```ts
// SDK 层
agent.aiLocate('搜索按钮', {
  zoomStrategy: 'zoomclick',
  zoomConfig: { inDepth: 4, inRatio: 0.6 },
});

// 或环境变量
// MIDSCENE_ZOOM_STRATEGY=uizoomer MIDSCENE_ZOOM_NUM_SAMPLES=4 npx midscene ...
```

---

## 9. 待定设计决策(动手前对齐)

| # | 问题 | 建议 |
|---|---|---|
| 1 | UI-Zoomer 在后端不支持 `logprobs` 时怎么办? | 自动降级为 'zoomclick'(记入 trace.warn) |
| 2 | `temperature=0.9` + 多次采样是否会让报告变慢 8×? | 是。需要把 token 用量 + 时延写进 trace,方便排查 |
| 3 | 与现有 `searchAreaPrompt` / `deepLocate` 的关系? | `searchAreaPrompt` 由用户显式提供(优先级最高);`zoomStrategy` 是自动触发,二者不冲突但应避免同时开启 |
| 4 | `usage` 如何累加? | 每个 `callAIWithObjectResponse` 调用后把 `usage` 累加,最终 `taskInfo.usage` 给一个总和 |
| 5 | dump JSON 是否破坏向后兼容? | AGENTS.md 明示 `ReportActionDump` 不需要兼容,新字段 `zoomTrace?` 可选添加 |
| 6 | 失败回退策略? | UI-Zoomer 全空采样 → throw(AGENTS 原则);ZoomClick refine 失败 → 用上一次的 center,继续下一轮,若全部失败 throw |
| 7 | 是否支持 Android/iOS 的 native 截图? | `UiContext.screenshot.base64` 在所有 platform 都是 base64,直接复用,无需额外适配 |

---

## 10. 测试与验证

按 `midscene/AGENTS.md` 的 validation guidance:

1. **单元测试**
   - `packages/core/tests/ai/inspect-zoom.test.ts`(新):覆盖 `voteBbox` / `spatialConsensus` / `gaussianCropBox` / `cropByCenter` 的纯函数路径,无需 LLM
   - `packages/core/tests/ai/llm-inspect.test.ts`:新增 `AiLocateElementWithZoom` 的 AI test,需要 `MIDSCENE_MODEL_BASE_URL`

2. **构建**
   - `npx nx build core`(改动了导出)
   - 涉及 `shared/src/env` 时:`npx nx build shared`

3. **Lint**
   - `pnpm run lint`(提交前必跑)

4. **e2e**
   - 选一个目标场景(如 `web-integration` 的 playground)做端到端:小图标点击、密集表格中定位
   - 打开/关闭 `zoomStrategy`,对比成功率与时延

5. **基准数据集(可选)**
   - 若有 ScreenSpot-v2 / ScreenSpot-Pro 截图,跑前后对比,验证增益幅度(参考论文报告)

---

## 11. 迁移与回滚

- 灰度开关:`MIDSCENE_ZOOM_STRATEGY=off` 可在生产环境随时关闭,等价于改动前行为
- 字段可选:`zoomTrace?` / `zoomStrategy?` 都是 optional,旧 report 文件不受影响
- 回滚:删 `AiLocateElementWithZoom` 在 `service/index.ts:147` 的调用,恢复为 `AiLocateElement` 即可,不涉及数据结构变更

---

## 12. 实施顺序建议

1. **Day 1-2**:扩 `callAIWithObjectResponse`(只加参数,不动默认) + 补 `cropByCenter` + 单元测试
2. **Day 3-4**:实现 `runZoomClick`(无 logprobs 依赖,先打通流程)+ 写一个 AI test 验证
3. **Day 5-6**:`runUiZoomer` + `voteBbox` / `spatialConsensus` / `gaussianCropBox`
4. **Day 7**:`AiLocateElementWithZoom` 包装 + 接入 `service/index.ts` + dump 字段
5. **Day 8**:`IModelConfig` / `MIDSCENE_ZOOM_STRATEGY` 接入,文档双语
6. **Day 9-10**:在 web playground 做 e2e,收集 trace 数据,调整默认参数

---

## 13. 开放问题

- 是否把 `inspect-zoom.ts` 拆成 `inspect-uizoomer.ts` + `inspect-zoomclick.ts`?目前倾向合并到一个文件,因为两个 strategy 共享 `voteBbox` / `cropByCenter` 等工具。
- 是否要支持"策略组合"(例如 ZoomClick 做 prezoom,UI-Zoomer 做 refine)?暂不支持,等基础能力稳了再说。
- 是否在 `agent` 层暴露 `setZoomStrategy(strategy)` 运行时 API?(参考 `service/index.ts` 已有 `taskInfo` 链)建议放到 v0.5+ 再做。
