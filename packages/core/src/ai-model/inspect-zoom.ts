import type { AIUsageInfo, Rect, UIContext } from '@/types';
import type { AIElementLocateResponse } from '@/types';
import type { IModelConfig, TZoomStrategy } from '@midscene/shared/env';
import {
  MIDSCENE_ZOOM_STRATEGY,
  globalConfigManager,
} from '@midscene/shared/env';
import { generateElementByRect } from '@midscene/shared/extractor';
import { cropByCenter, cropByRect } from '@midscene/shared/img';
import { getDebug } from '@midscene/shared/logger';
import type { LocateResultElement } from '@midscene/shared/types';
import { assert } from '@midscene/shared/utils';
import type { TUserPrompt } from '../common';
import {
  AiLocateElement,
  extraTextFromUserPrompt,
  promptsToChatParam,
} from './inspect';
import type { InspectAIArgs } from './inspect';
import type { ModelRuntime } from './models';
import {
  findElementPrompt,
  systemPromptToLocateElement,
} from './prompt/llm-locator';
import { callAIWithObjectResponse } from './service-caller/index';
import type { PixelBbox } from './shared/model-locate-result';
import { prepareModelImage } from './workflows/image-preprocess';
import { pixelBboxToRect } from './workflows/inspect/locate-result-rect';
import type {
  LocateOptions,
  LocateResult,
  SearchAreaConfig,
} from './workflows/inspect/types';

const debugZoom = getDebug('ai:zoom');

/* ------------------------------------------------------------------ *
 * 公共类型
 * ------------------------------------------------------------------ */

export interface ZoomCropRect extends Rect {
  /** 哪一轮放大产生了该裁剪（0 表示 prezoom 阶段）。 */
  depth: number;
  /**
   * 实际送入模型的图片在可选放大步骤之后的宽/高。
   */
  scaledWidth: number;
  scaledHeight: number;
}

export interface ZoomTrace {
  strategy: TZoomStrategy;
  attempts: number;
  /** UI-Zoomer 的可靠性评分 S（如适用）。 */
  gatingScore?: number;
  /** 算法是否进入了「裁剪再细化」分支。 */
  usedZoom: boolean;
  /** 算法实际喂给模型的裁剪框，使用原图坐标。 */
  cropRects?: ZoomCropRect[];
  /** 给人看的简短告警（例如 "logprobs unsupported, fell back to zoomclick"）。 */
  warning?: string;
}

export type ZoomLocateResult = LocateResult & { zoomTrace: ZoomTrace };

export interface ZoomClickConfig {
  inDepth?: number;
  inRatio?: number;
  minCropSize?: number;
  patchSize?: number;
  prezoomPxThresh?: number;
  scale?: number;
}

export interface UiZoomerConfig {
  numSamples?: number;
  gatingThreshold?: number;
  sigmaScale?: number;
  minCropSize?: number;
  scale?: number;
}

export interface AiLocateElementWithZoomOptions extends LocateOptions {
  targetElementDescription: TUserPrompt;
  /** 覆盖 model config 的默认设置。最高优先级。 */
  zoomStrategy?: TZoomStrategy;
  /** 覆盖 model config 的默认设置。 */
  zoomConfig?: ZoomClickConfig & UiZoomerConfig;
}

export const ZOOM_CLICK_DEFAULTS = {
  inDepth: 3,
  inRatio: 0.5,
  minCropSize: 768,
  patchSize: 2,
  prezoomPxThresh: 50,
  scale: 2,
} as const;

export const UI_ZOOMER_DEFAULTS = {
  numSamples: 8,
  gatingThreshold: 1.5,
  sigmaScale: 3.5,
  minCropSize: 512,
  scale: 2,
} as const;

/* ------------------------------------------------------------------ *
 * 纯辅助函数（导出供单元测试使用）
 * ------------------------------------------------------------------ */

export interface BboxSample {
  bbox: PixelBbox; // [left, top, right, bottom]，使用同一图像坐标系
  avgLogprob?: number;
}

export function rectCenter(rect: Rect): { x: number; y: number } {
  return {
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
  };
}

export function iou(a: PixelBbox, b: PixelBbox): number {
  const interLeft = Math.max(a[0], b[0]);
  const interTop = Math.max(a[1], b[1]);
  const interRight = Math.min(a[2], b[2]);
  const interBottom = Math.min(a[3], b[3]);
  const interW = Math.max(0, interRight - interLeft + 1);
  const interH = Math.max(0, interBottom - interTop + 1);
  const inter = interW * interH;
  if (inter === 0) return 0;
  const areaA = Math.max(0, a[2] - a[0] + 1) * Math.max(0, a[3] - a[1] + 1);
  const areaB = Math.max(0, b[2] - b[0] + 1) * Math.max(0, b[3] - b[1] + 1);
  const union = areaA + areaB - inter;
  return union > 0 ? inter / union : 0;
}

export function spatialConsensus(boxes: PixelBbox[]): number {
  if (boxes.length < 2) return 1;
  let sum = 0;
  let n = 0;
  for (let i = 0; i < boxes.length; i++) {
    for (let j = 0; j < boxes.length; j++) {
      if (i === j) continue;
      sum += iou(boxes[i], boxes[j]);
      n += 1;
    }
  }
  return n > 0 ? sum / n : 0;
}

export function voteBbox(
  samples: BboxSample[],
  iouThreshold = 0.5,
): { bbox: PixelBbox; center: { x: number; y: number }; confidence: number } {
  if (samples.length === 0) {
    throw new Error('voteBbox: no samples provided');
  }
  // 对每个采样，统计与之「兼容」（IoU > 阈值）的其他采样数量。
  // 得票最多的采样胜出（票数相同则按置信度决断）。置信度定义为
  // 胜出组内 exp(avgLogprob) 的平均值。
  const groups: Array<{ leader: number; members: number[]; confSum: number }> =
    [];
  const seen = new Array(samples.length).fill(false);
  for (let i = 0; i < samples.length; i++) {
    if (seen[i]) continue;
    const members = [i];
    let confSum = expLogprob(samples[i].avgLogprob);
    for (let j = i + 1; j < samples.length; j++) {
      if (seen[j]) continue;
      if (iou(samples[i].bbox, samples[j].bbox) > iouThreshold) {
        members.push(j);
        confSum += expLogprob(samples[j].avgLogprob);
      }
    }
    for (const m of members) seen[m] = true;
    groups.push({ leader: i, members, confSum });
  }

  groups.sort((a, b) => {
    if (b.members.length !== a.members.length) {
      return b.members.length - a.members.length;
    }
    return b.confSum - a.confSum;
  });

  const winner = groups[0];
  const confidence = winner.confSum / winner.members.length;
  const leader = samples[winner.leader];
  return {
    bbox: leader.bbox,
    center: bboxCenter(leader.bbox),
    confidence,
  };
}

function expLogprob(lp?: number): number {
  if (typeof lp !== 'number' || !Number.isFinite(lp)) return 1;
  return Math.exp(lp);
}

export function bboxCenter(bbox: PixelBbox): { x: number; y: number } {
  return {
    x: (bbox[0] + bbox[2]) / 2,
    y: (bbox[1] + bbox[3]) / 2,
  };
}

/**
 * 当 UI-Zoomer 多采样一致性较低时，计算其自适应高斯裁剪框。
 *
 * 1. 密度过滤：保留中心点最接近中位数中心的 75% 采样。
 * 2. varInter = 过滤后中心的方差。
 * 3. varIntra = 过滤后各采样 (size/4)^2 的均值。
 * 4. sigmaTotal = sqrt(varInter + varIntra)（按各轴分别计算）。
 * 5. radius = sigmaScale * sigmaTotal。
 * 6. center = 过滤后中心的均值。
 * 7. 裁剪框 = [center - radius, center + radius]，在每条轴上夹到 [0,1]，
 *    且保证像素尺寸至少为 minCropSize（依据 shotSize 换算）。
 */
export function gaussianCropBox(
  samples: BboxSample[],
  shotSize: { width: number; height: number },
  sigmaScale: number,
  minCropSize: number,
): PixelBbox {
  if (samples.length === 0) {
    throw new Error('gaussianCropBox: no samples provided');
  }

  // 步骤 1：密度过滤（保留中心点最接近中位数中心的 75%）。
  const centers = samples.map((s) => bboxCenter(s.bbox));
  const medianX = median(centers.map((c) => c.x));
  const medianY = median(centers.map((c) => c.y));
  const distances = centers.map((c) =>
    Math.hypot(c.x - medianX, c.y - medianY),
  );
  const keepCount = Math.max(1, Math.floor(samples.length * 0.75));
  const sorted = samples
    .map((s, i) => ({ sample: s, center: centers[i], d: distances[i] }))
    .sort((a, b) => a.d - b.d)
    .slice(0, keepCount);
  const keptCenters = sorted.map((x) => x.center);
  const keptSamples = sorted.map((x) => x.sample);

  // 步骤 2：过滤后中心的 inter-方差。
  const meanX = mean(keptCenters.map((c) => c.x));
  const meanY = mean(keptCenters.map((c) => c.y));
  const varInterX =
    keptCenters.length > 1
      ? variance(
          keptCenters.map((c) => c.x),
          meanX,
        )
      : 0;
  const varInterY =
    keptCenters.length > 1
      ? variance(
          keptCenters.map((c) => c.y),
          meanY,
        )
      : 0;

  // 步骤 3：尺寸的 intra-方差。
  const intraXList = keptSamples.map(
    (s) => Math.max(1, s.bbox[2] - s.bbox[0] + 1) / 4,
  );
  const intraYList = keptSamples.map(
    (s) => Math.max(1, s.bbox[3] - s.bbox[1] + 1) / 4,
  );
  const varIntraX = mean(intraXList.map((v) => v * v));
  const varIntraY = mean(intraYList.map((v) => v * v));

  // 步骤 4：各轴上的总 sigma。
  const sigmaX = Math.sqrt(varInterX + varIntraX);
  const sigmaY = Math.sqrt(varInterY + varIntraY);

  // 步骤 5：归一化坐标下的半径。
  const radiusX = (sigmaScale * sigmaX) / shotSize.width;
  const radiusY = (sigmaScale * sigmaY) / shotSize.height;

  // 步骤 6：以过滤后的中心为基准，在原图像素坐标内构造裁剪框。
  let left = meanX - radiusX * shotSize.width;
  let top = meanY - radiusY * shotSize.height;
  let right = meanX + radiusX * shotSize.width;
  let bottom = meanY + radiusY * shotSize.height;

  // 步骤 7：先夹到原图边界（裁剪只能落在图像内）。
  left = Math.max(0, left);
  top = Math.max(0, top);
  right = Math.min(shotSize.width, right);
  bottom = Math.min(shotSize.height, bottom);

  // 步骤 8：裁剪后如果还不到 minCropSize，往"还有空间"的一边扩展。
  // 这样能保证 minCropSize 在中心贴近边缘时仍被满足。
  if (right - left < minCropSize) {
    const needed = minCropSize - (right - left);
    const roomRight = shotSize.width - right;
    const roomLeft = left;
    if (roomRight >= needed) {
      right += needed;
    } else if (roomLeft >= needed) {
      left -= needed;
    } else {
      right += roomRight;
      left -= needed - roomRight;
    }
  }
  if (bottom - top < minCropSize) {
    const needed = minCropSize - (bottom - top);
    const roomBottom = shotSize.height - bottom;
    const roomTop = top;
    if (roomBottom >= needed) {
      bottom += needed;
    } else if (roomTop >= needed) {
      top -= needed;
    } else {
      bottom += roomBottom;
      top -= needed - roomBottom;
    }
  }

  return [
    Math.round(left),
    Math.round(top),
    Math.round(right),
    Math.round(bottom),
  ];
}

function mean(xs: number[]): number {
  if (xs.length === 0) return 0;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function variance(xs: number[], mu: number): number {
  if (xs.length < 2) return 0;
  return xs.reduce((acc, x) => acc + (x - mu) * (x - mu), 0) / xs.length;
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

/* ------------------------------------------------------------------ *
 * 通用预处理辅助函数
 * ------------------------------------------------------------------ */

function addUsage(a?: AIUsageInfo, b?: AIUsageInfo): AIUsageInfo | undefined {
  if (!a && !b) return undefined;
  return {
    ...(a ?? ({} as AIUsageInfo)),
    ...(b ?? {}),
    prompt_tokens: (a?.prompt_tokens ?? 0) + (b?.prompt_tokens ?? 0),
    completion_tokens:
      (a?.completion_tokens ?? 0) + (b?.completion_tokens ?? 0),
    total_tokens: (a?.total_tokens ?? 0) + (b?.total_tokens ?? 0),
    cached_input: (a?.cached_input ?? 0) + (b?.cached_input ?? 0),
    time_cost: (a?.time_cost ?? 0) + (b?.time_cost ?? 0),
    model_name: a?.model_name ?? b?.model_name,
    model_description: a?.model_description ?? b?.model_description,
    slot: a?.slot ?? b?.slot,
    intent: a?.intent ?? b?.intent,
    request_id: a?.request_id ?? b?.request_id,
  } as AIUsageInfo;
}

/**
 * 构造标准定位流程所用的 system + user 消息以及预处理后的图片。
 * UI-Zoomer 用它发起多采样请求，所用图片与单次流程一致。
 */
async function buildLocateMessages(options: {
  context: UIContext;
  targetElementDescription: TUserPrompt;
  modelRuntime: ModelRuntime;
}): Promise<{
  msgs: InspectAIArgs;
  preparedSize: { width: number; height: number };
  contentSize: { width: number; height: number };
  imagePayload: string;
}> {
  const { context, targetElementDescription, modelRuntime } = options;
  const { adapter } = modelRuntime;
  assert(
    adapter.locate.kind === 'standard',
    'zoom strategies require a standard locate adapter',
  );

  const sourceImage = context.screenshot.base64;
  assert(sourceImage, 'screenshot base64 is required');
  assert(
    targetElementDescription,
    'cannot find the target element description',
  );
  const descriptionText = extraTextFromUserPrompt(targetElementDescription);

  const systemPrompt = systemPromptToLocateElement(
    adapter.locate.resultAdapter.promptSpec,
  );

  const prepared = await prepareModelImage({
    imageBase64: sourceImage,
    width: context.shotSize.width,
    height: context.shotSize.height,
    policy: adapter.imagePreprocess,
  });

  const msgs: InspectAIArgs = [
    { role: 'system', content: systemPrompt },
    {
      role: 'user',
      content: [
        {
          type: 'image_url',
          image_url: { url: prepared.imageBase64, detail: 'high' },
        },
        { type: 'text', text: findElementPrompt(descriptionText) },
      ],
    },
  ];

  if (typeof targetElementDescription !== 'string') {
    const addOns = await promptsToChatParam({
      images: targetElementDescription.images,
      convertHttpImage2Base64: targetElementDescription.convertHttpImage2Base64,
    });
    msgs.push(...addOns);
  }

  return {
    msgs,
    preparedSize: prepared.preparedSize,
    contentSize: prepared.contentSize,
    imagePayload: prepared.imageBase64,
  };
}

/**
 * 在给定 context 上运行一次 AiLocateElement，通过 `searchConfig.mapping`
 * 将结果矩形归一化回原图坐标，并返回矩形和 usage / element 信息。
 */
async function locateOnImage(options: {
  context: UIContext;
  targetElementDescription: TUserPrompt;
  searchConfig?: SearchAreaConfig;
  modelRuntime: ModelRuntime;
  abortSignal?: AbortSignal;
}): Promise<LocateResult> {
  return AiLocateElement({
    context: options.context,
    searchConfig: options.searchConfig,
    modelRuntime: options.modelRuntime,
    abortSignal: options.abortSignal,
    targetElementDescription: options.targetElementDescription,
  });
}

function makeTrace(
  strategy: TZoomStrategy,
  attempts: number,
  usedZoom: boolean,
  cropRects?: ZoomCropRect[],
  warning?: string,
  gatingScore?: number,
): ZoomTrace {
  return {
    strategy,
    attempts,
    usedZoom,
    ...(cropRects ? { cropRects } : {}),
    ...(warning ? { warning } : {}),
    ...(gatingScore !== undefined ? { gatingScore } : {}),
  };
}

/* ------------------------------------------------------------------ *
 * ZoomClick 算法
 * ------------------------------------------------------------------ */

export async function runZoomClick(
  options: AiLocateElementWithZoomOptions,
): Promise<ZoomLocateResult> {
  const { context, targetElementDescription, modelRuntime, abortSignal } =
    options;
  const cfg = { ...ZOOM_CLICK_DEFAULTS, ...(options.zoomConfig ?? {}) };

  const cropRects: ZoomCropRect[] = [];
  let attempts = 0;
  let usageAcc: AIUsageInfo | undefined;

  // ① 预放大：全图 + NxN patch 网格。
  const direct = await locateOnImage({
    context,
    targetElementDescription,
    modelRuntime,
    abortSignal,
  });
  attempts += 1;
  usageAcc = addUsage(usageAcc, direct.usage);

  const patches = await prezoomPatches({
    context,
    targetElementDescription,
    patchSize: cfg.patchSize,
    modelRuntime,
    abortSignal,
  });
  attempts += patches.length;
  for (const p of patches) {
    usageAcc = addUsage(usageAcc, p.usage);
  }

  let center: { x: number; y: number } | undefined;
  if (direct.rect) {
    center = rectCenter(direct.rect);
    if (patches.length > 0) {
      let minDist = Number.POSITIVE_INFINITY;
      let nearest: (typeof patches)[number] | undefined;
      for (const p of patches) {
        const d = Math.hypot(p.point.x - center.x, p.point.y - center.y);
        if (d < minDist) {
          minDist = d;
          nearest = p;
        }
      }
      if (nearest && minDist > cfg.prezoomPxThresh) {
        // 全图预测与任一 patch 预测都相距过远：以最近的 patch 为准。
        center = nearest.point;
      }
    }
  } else if (patches.length > 0) {
    center = patches[0].point;
  } else {
    throw new Error(
      'ZoomClick: prezoom produced no candidate (full-image + all patches returned no bbox)',
    );
  }

  // ② 迭代放大。
  let lastResult: LocateResult = {
    ...direct,
    rect: center
      ? { left: center.x, top: center.y, width: 1, height: 1 }
      : direct.rect,
  };

  for (let depth = 1; depth <= cfg.inDepth; depth++) {
    if (!center) break;
    const shortSide = Math.min(context.shotSize.width, context.shotSize.height);
    const side = Math.max(cfg.minCropSize, shortSide * cfg.inRatio ** depth);

    const crop = await cropByCenter(
      context.screenshot.base64,
      center,
      side,
      cfg.scale,
    );
    cropRects.push({
      left: crop.rect.left,
      top: crop.rect.top,
      width: crop.rect.width,
      height: crop.rect.height,
      depth,
      scaledWidth: crop.width,
      scaledHeight: crop.height,
    });

    const subContext: UIContext = {
      ...context,
      screenshot: { base64: crop.imageBase64 } as UIContext['screenshot'],
      shotSize: { width: crop.width, height: crop.height },
    };
    const subSearch: SearchAreaConfig = {
      sourceRect: {
        left: crop.rect.left,
        top: crop.rect.top,
        width: crop.rect.width,
        height: crop.rect.height,
      },
      image: {
        imageBase64: crop.imageBase64,
        width: crop.width,
        height: crop.height,
      },
      mapping: {
        offset: { x: crop.rect.left, y: crop.rect.top },
        scale: cfg.scale,
      },
    };

    const r = await locateOnImage({
      context: subContext,
      searchConfig: subSearch,
      targetElementDescription,
      modelRuntime,
      abortSignal,
    });
    attempts += 1;
    usageAcc = addUsage(usageAcc, r.usage);
    lastResult = r;

    if (!r.rect) {
      // 已无法继续细化，保留上一次的中心点。
      break;
    }

    // 把细化后的 bbox 中心映射回原图坐标。
    const inner = rectCenter(r.rect);
    center = {
      x: crop.rect.left + inner.x,
      y: crop.rect.top + inner.y,
    };
  }

  // 把 lastResult.rect 映射回原图坐标。细化阶段使用了带 mapping 的
  // searchConfig，所以 AiLocateElement 已经返回原图坐标的矩形。
  // 第一次的直接调用没有 mapping，矩形本来就是原图坐标。
  // 总之 lastResult.rect 始终位于原图坐标系。
  const trace = makeTrace('zoomclick', attempts, true, cropRects);
  return {
    ...lastResult,
    usage: usageAcc ?? lastResult.usage,
    zoomTrace: trace,
  };
}

async function prezoomPatches(options: {
  context: UIContext;
  targetElementDescription: TUserPrompt;
  patchSize: number;
  modelRuntime: ModelRuntime;
  abortSignal?: AbortSignal;
}): Promise<
  Array<{ point: { x: number; y: number }; patch: Rect; usage?: AIUsageInfo }>
> {
  const {
    context,
    targetElementDescription,
    patchSize,
    modelRuntime,
    abortSignal,
  } = options;
  const cellW = context.shotSize.width / patchSize;
  const cellH = context.shotSize.height / patchSize;
  const out: Array<{
    point: { x: number; y: number };
    patch: Rect;
    usage?: AIUsageInfo;
  }> = [];

  for (let r = 0; r < patchSize; r++) {
    for (let c = 0; c < patchSize; c++) {
      const patch: Rect = {
        left: c * cellW,
        top: r * cellH,
        width: cellW,
        height: cellH,
      };
      const { imageBase64, width, height } = await cropByRect(
        context.screenshot.base64,
        patch,
      );
      const subContext: UIContext = {
        ...context,
        screenshot: { base64: imageBase64 } as UIContext['screenshot'],
        shotSize: { width, height },
      };
      const res = await locateOnImage({
        context: subContext,
        targetElementDescription,
        modelRuntime,
        abortSignal,
      });
      if (res.rect) {
        const inner = rectCenter(res.rect);
        out.push({
          point: { x: patch.left + inner.x, y: patch.top + inner.y },
          patch,
          usage: res.usage,
        });
      } else if (res.usage) {
        // 即便 patch 没有给出结果，也要把它产生的 usage 计费。
        out.push({
          point: { x: Number.NaN, y: Number.NaN },
          patch,
          usage: res.usage,
        });
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * UI-Zoomer 算法
 * ------------------------------------------------------------------ */

export async function runUiZoomer(
  options: AiLocateElementWithZoomOptions,
): Promise<ZoomLocateResult> {
  const { context, targetElementDescription, modelRuntime, abortSignal } =
    options;
  const cfg = { ...UI_ZOOMER_DEFAULTS, ...(options.zoomConfig ?? {}) };

  // 与 genericLocate 一样准备图片和提示词。
  const { msgs, preparedSize, contentSize } = await buildLocateMessages({
    context,
    targetElementDescription,
    modelRuntime,
  });

  const result = await callAIWithObjectResponse<AIElementLocateResponse>(
    msgs,
    modelRuntime,
    {
      abortSignal,
      jsonParserSource: 'locate',
      n: cfg.numSamples,
      temperature: cfg.numSamples > 1 ? 0.9 : undefined,
      logprobs: true,
    },
  );

  const rawSamples = result.samples ?? [];
  const adapter = modelRuntime.adapter;
  assert(
    adapter.locate.kind === 'standard',
    'UI-Zoomer requires a standard locate adapter',
  );
  const resultAdapter = adapter.locate.resultAdapter;

  const samples: BboxSample[] = [];
  for (const s of rawSamples) {
    try {
      const pixelBbox = resultAdapter.adaptElementLocateResultToPixelBbox(
        s.content,
        { preparedSize, contentSize },
      );
      samples.push({ bbox: pixelBbox, avgLogprob: s.avgLogprob });
    } catch (e) {
      debugZoom(
        'UI-Zoomer: skipping unparseable sample: %s',
        (e as Error).message,
      );
    }
  }

  if (samples.length === 0) {
    throw new Error('UI-Zoomer: no valid bbox could be parsed from any sample');
  }

  // ② 可靠性评分。
  const cSpatial = spatialConsensus(samples.map((s) => s.bbox));
  const avgConf = mean(samples.map((s) => expLogprob(s.avgLogprob)));
  const S = cSpatial + avgConf;

  // ③ 分支：置信度足够则投票，否则走自适应裁剪。
  if (S > cfg.gatingThreshold) {
    const winner = voteBbox(samples);
    const rect = pixelBboxToRect(winner.bbox);
    const element: LocateResultElement = generateElementByRect(
      rect,
      extraTextFromUserPrompt(targetElementDescription) as string,
    );
    return {
      rect,
      parseResult: { element, errors: [] },
      rawResponse: JSON.stringify(rawSamples),
      usage: result.usage,
      reasoning_content: result.reasoning_content,
      zoomTrace: makeTrace(
        'uizoomer',
        samples.length,
        false,
        undefined,
        undefined,
        S,
      ),
    };
  }

  // ④ 自适应高斯裁剪。
  const cropBbox = gaussianCropBox(
    samples,
    context.shotSize,
    cfg.sigmaScale,
    cfg.minCropSize,
  );
  const cropRect: Rect = {
    left: cropBbox[0],
    top: cropBbox[1],
    width: cropBbox[2] - cropBbox[0] + 1,
    height: cropBbox[3] - cropBbox[1] + 1,
  };

  const {
    imageBase64,
    width: scaledW,
    height: scaledH,
  } = await cropByCenter(
    context.screenshot.base64,
    bboxCenter(cropBbox),
    cropRect.width,
    cfg.scale,
  );

  const subContext: UIContext = {
    ...context,
    screenshot: { base64: imageBase64 } as UIContext['screenshot'],
    shotSize: { width: scaledW, height: scaledH },
  };
  const subSearch: SearchAreaConfig = {
    sourceRect: cropRect,
    image: { imageBase64, width: scaledW, height: scaledH },
    mapping: {
      offset: { x: cropRect.left, y: cropRect.top },
      scale: cfg.scale,
    },
  };

  const refined = await locateOnImage({
    context: subContext,
    searchConfig: subSearch,
    targetElementDescription,
    modelRuntime,
    abortSignal,
  });

  // ⑥ 借助 searchConfig.mapping，细化结果已经是原图坐标。
  const cropRects: ZoomCropRect[] = [
    {
      ...cropRect,
      depth: 1,
      scaledWidth: scaledW,
      scaledHeight: scaledH,
    },
  ];
  const combinedUsage = addUsage(result.usage, refined.usage);
  return {
    ...refined,
    usage: combinedUsage ?? refined.usage,
    zoomTrace: makeTrace(
      'uizoomer',
      samples.length + 1,
      true,
      cropRects,
      undefined,
      S,
    ),
  };
}

/* ------------------------------------------------------------------ *
 * 对外包装函数
 * ------------------------------------------------------------------ */

/**
 * 按以下优先级解析出实际生效的 zoom 策略：
 *   1. `opts.zoomStrategy`
 *   2. `modelConfig.zoomStrategy`
 *   3. 环境变量 `MIDSCENE_ZOOM_STRATEGY`
 *   4. 'off'
 */
export function resolveZoomStrategy(
  opts: { zoomStrategy?: TZoomStrategy },
  modelConfig: IModelConfig,
): TZoomStrategy {
  if (opts.zoomStrategy) return opts.zoomStrategy;
  if (modelConfig.zoomStrategy) return modelConfig.zoomStrategy;
  const env = globalConfigManager.getEnvConfigValue(MIDSCENE_ZOOM_STRATEGY);
  if (env) return env as TZoomStrategy;
  return 'off';
}

/**
 * 为 'auto' 值挑选具体的策略。优先选择 zoomclick，因为它不依赖 logprobs /
 * n>1，兼容所有 OpenAI 兼容后端。仅当调用方通过 opts 或 modelConfig 显式
 * 请求 uizoomer 时才会回退到 uizoomer。
 */
function resolveAutoStrategy(
  requested: TZoomStrategy,
  modelConfig: IModelConfig,
): TZoomStrategy {
  if (requested !== 'auto') return requested;
  return 'zoomclick';
}

/**
 * 对外包装函数：当解析到的策略为 'off' 时直接透传到 `AiLocateElement`；
 * 否则分派到对应的算法实现。返回类型为
 * `LocateResult & { zoomTrace: ZoomTrace }`。
 */
export async function AiLocateElementWithZoom(
  options: AiLocateElementWithZoomOptions,
): Promise<ZoomLocateResult> {
  const { modelRuntime } = options;
  const requested = resolveZoomStrategy(options, modelRuntime.config);
  const strategy = resolveAutoStrategy(requested, modelRuntime.config);

  if (strategy === 'off') {
    const base = await AiLocateElement(options);
    return {
      ...base,
      zoomTrace: makeTrace('off', 1, false),
    };
  }

  // Non-'off' 分支可能在算法层抛错（例如 runZoomClick 在 prezoom 阶段
  // 全图 + 全部 patch 都没返回 bbox 时会 throw）。这里把它们收成
  // parseResult.errors + zoomTrace.warning 的形式返回，让
  // Service.locate 走原本的错误路径生成带 dump 的 ServiceError，保证
  // task-builder 能把 taskInfo.zoomTrace 写回 task.log.dump。如果让
  // 异常直接冒出去，task-builder 只对 ServiceError 应用 dump（参见
  // packages/core/src/agent/task-builder.ts:546-550），locate 任务就
  // 拿不到 dump，下游按 dump 路径做的断言（典型如
  // packages/computer/tests/ai/zoom.test.ts:122-124）会全挂。
  const runStrategy = async (): Promise<ZoomLocateResult> => {
    if (strategy === 'zoomclick') {
      return runZoomClick(options);
    }
    if (strategy === 'uizoomer') {
      return runUiZoomer(options);
    }
    throw new Error(`Unknown zoom strategy: ${strategy}`);
  };

  try {
    return await runStrategy();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      rect: undefined,
      parseResult: {
        element: undefined,
        errors: [`zoom ${strategy} failed: ${message}`],
      },
      rawResponse: '',
      usage: undefined,
      reasoning_content: undefined,
      zoomTrace: makeTrace(strategy, 1, false, undefined, message),
    };
  }
}
