import type { AIUsageInfo, Rect, UIContext } from '@/types';
import { generateElementByRect } from '@midscene/shared/extractor';
import { cropByCenter, cropByRect } from '@midscene/shared/img';
import { getDebug } from '@midscene/shared/logger';
import { assert } from '@midscene/shared/utils';
import type { LocateResultElement } from '@midscene/shared/types';
import type { IModelConfig, TZoomStrategy } from '@midscene/shared/env';
import { globalConfigManager } from '@midscene/shared/env';
import { AiLocateElement, extraTextFromUserPrompt, promptsToChatParam } from './inspect';
import { callAIWithObjectResponse } from './service-caller/index';
import type { ModelRuntime } from './models';
import type { LocateOptions, LocateResult, SearchAreaConfig } from './workflows/inspect/types';
import { prepareModelImage } from './workflows/image-preprocess';
import { pixelBboxToRect } from './workflows/inspect/locate-result-rect';
import {
  findElementPrompt,
  systemPromptToLocateElement,
} from './prompt/llm-locator';
import type { TUserPrompt } from '../common';
import type { InspectAIArgs } from './inspect';
import type { AIElementLocateResponse } from '@/types';
import type { PixelBbox } from './shared/model-locate-result';

const debugZoom = getDebug('ai:zoom');

/* ------------------------------------------------------------------ *
 * Public types
 * ------------------------------------------------------------------ */

export interface ZoomCropRect extends Rect {
  /** Which zoom iteration produced this crop (0 for the prezoom pass). */
  depth: number;
  /**
   * Width/height of the image that was actually sent to the model after
   * the optional upscale step.
   */
  scaledWidth: number;
  scaledHeight: number;
}

export interface ZoomTrace {
  strategy: TZoomStrategy;
  attempts: number;
  /** UI-Zoomer reliability score S, when applicable. */
  gatingScore?: number;
  /** Whether the algorithm entered its crop-and-refine branch. */
  usedZoom: boolean;
  /** Crops the algorithm actually ran the model on, in original-image coords. */
  cropRects?: ZoomCropRect[];
  /** A short human-readable warning (e.g. "logprobs unsupported, fell back to zoomclick"). */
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
  /** Override the model config default. Highest priority. */
  zoomStrategy?: TZoomStrategy;
  /** Override the model config default. */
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
 * Pure helpers (exported for unit testing)
 * ------------------------------------------------------------------ */

export interface BboxSample {
  bbox: PixelBbox; // [left, top, right, bottom] in the same image space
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
  // For each sample, count how many other samples are "compatible" (IoU > threshold).
  // The most-voted sample (tie-broken by confidence) wins. Confidence is the
  // mean exp(avgLogprob) over the winning group.
  const groups: Array<{ leader: number; members: number[]; confSum: number }> = [];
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
 * Compute the adaptive Gaussian crop box used by UI-Zoomer when the
 * multi-sample agreement is low.
 *
 * 1. Density-filter: keep the 75% of samples whose centers are closest
 *    to the median center.
 * 2. varInter = variance of the filtered centers.
 * 3. varIntra = mean of (size/4)^2 across filtered samples.
 * 4. sigmaTotal = sqrt(varInter + varIntra) (per axis).
 * 5. radius = sigmaScale * sigmaTotal.
 * 6. center = mean of filtered centers.
 * 7. crop box = [center - radius, center + radius], clipped to [0,1] in
 *    each axis and to at least minCropSize in pixels (using shotSize).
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

  // Step 1: density filter (keep 75% closest to median center).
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

  // Step 2: inter-variance of centers.
  const meanX = mean(keptCenters.map((c) => c.x));
  const meanY = mean(keptCenters.map((c) => c.y));
  const varInterX = keptCenters.length > 1 ? variance(keptCenters.map((c) => c.x), meanX) : 0;
  const varInterY = keptCenters.length > 1 ? variance(keptCenters.map((c) => c.y), meanY) : 0;

  // Step 3: intra-variance of sizes.
  const intraXList = keptSamples.map((s) => Math.max(1, s.bbox[2] - s.bbox[0] + 1) / 4);
  const intraYList = keptSamples.map((s) => Math.max(1, s.bbox[3] - s.bbox[1] + 1) / 4);
  const varIntraX = mean(intraXList.map((v) => v * v));
  const varIntraY = mean(intraYList.map((v) => v * v));

  // Step 4: total sigma per axis.
  const sigmaX = Math.sqrt(varInterX + varIntraX);
  const sigmaY = Math.sqrt(varInterY + varIntraY);

  // Step 5: radius in normalized units.
  const radiusX = (sigmaScale * sigmaX) / shotSize.width;
  const radiusY = (sigmaScale * sigmaY) / shotSize.height;

  // Step 6: build crop box around the filtered center, in normalized [0,1] coords.
  // Convert to image coords first, then enforce minCropSize, then clip.
  let left = meanX - radiusX * shotSize.width;
  let top = meanY - radiusY * shotSize.height;
  let right = meanX + radiusX * shotSize.width;
  let bottom = meanY + radiusY * shotSize.height;

  // Enforce minimum crop size in pixels.
  const w = right - left;
  const h = bottom - top;
  if (w < minCropSize) {
    const pad = (minCropSize - w) / 2;
    left -= pad;
    right += pad;
  }
  if (h < minCropSize) {
    const pad = (minCropSize - h) / 2;
    top -= pad;
    bottom += pad;
  }

  // Step 7: clip to image bounds.
  left = Math.max(0, left);
  top = Math.max(0, top);
  right = Math.min(shotSize.width, right);
  bottom = Math.min(shotSize.height, bottom);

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
 * Common preparation helpers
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
 * Build the system + user messages the standard locate flow uses, plus the
 * prepared image. Used by UI-Zoomer to make its multi-sample call with the
 * same image the single-shot flow would have sent.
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
  assert(targetElementDescription, 'cannot find the target element description');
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
 * Run a single AiLocateElement on the given context, normalize the resulting
 * rect to original-image coords via any `searchConfig.mapping`, and return
 * the rect plus usage/element info.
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
 * ZoomClick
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

  // ① Pre-zoom: full-image + NxN patch grid.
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
        // Full-image prediction is too far from any patch prediction: trust
        // the nearest patch instead.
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

  // ② Iterative zoom-in.
  let lastResult: LocateResult = {
    ...direct,
    rect: center
      ? { left: center.x, top: center.y, width: 1, height: 1 }
      : direct.rect,
  };

  for (let depth = 1; depth <= cfg.inDepth; depth++) {
    if (!center) break;
    const shortSide = Math.min(context.shotSize.width, context.shotSize.height);
    const side = Math.max(
      cfg.minCropSize,
      shortSide * Math.pow(cfg.inRatio, depth),
    );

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
      // Cannot refine further; keep the previous center.
      break;
    }

    // Map the refined bbox center back to original-image coords.
    const inner = rectCenter(r.rect);
    center = {
      x: crop.rect.left + inner.x,
      y: crop.rect.top + inner.y,
    };
  }

  // Map lastResult's rect back to original-image coords. The refines used a
  // searchConfig with mapping, so AiLocateElement already returned a rect in
  // original coords. For the very first direct call, no mapping was used so
  // the rect is already in original coords. Either way, lastResult.rect is
  // in original-image space.
  const trace = makeTrace('zoomclick', attempts, true, cropRects);
  return { ...lastResult, usage: usageAcc ?? lastResult.usage, zoomTrace: trace };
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
  const { context, targetElementDescription, patchSize, modelRuntime, abortSignal } =
    options;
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
        // Still account for the cost even when the patch produced nothing.
        out.push({ point: { x: NaN, y: NaN }, patch, usage: res.usage });
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * UI-Zoomer
 * ------------------------------------------------------------------ */

export async function runUiZoomer(
  options: AiLocateElementWithZoomOptions,
): Promise<ZoomLocateResult> {
  const { context, targetElementDescription, modelRuntime, abortSignal } =
    options;
  const cfg = { ...UI_ZOOMER_DEFAULTS, ...(options.zoomConfig ?? {}) };

  // Prepare the image and prompts the same way genericLocate does.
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
      debugZoom('UI-Zoomer: skipping unparseable sample: %s', (e as Error).message);
    }
  }

  if (samples.length === 0) {
    throw new Error(
      'UI-Zoomer: no valid bbox could be parsed from any sample',
    );
  }

  // ② Reliability scoring.
  const cSpatial = spatialConsensus(samples.map((s) => s.bbox));
  const avgConf = mean(samples.map((s) => expLogprob(s.avgLogprob)));
  const S = cSpatial + avgConf;

  // ③ Branch: vote if confident, otherwise adaptive crop.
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
      zoomTrace: makeTrace('uizoomer', samples.length, false, undefined, undefined, S),
    };
  }

  // ④ Adaptive Gaussian crop.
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

  const { imageBase64, width: scaledW, height: scaledH } = await cropByCenter(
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

  // ⑥ The refined result is already in original coords thanks to searchConfig.mapping.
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
    zoomTrace: makeTrace('uizoomer', samples.length + 1, true, cropRects, undefined, S),
  };
}

/* ------------------------------------------------------------------ *
 * Public wrapper
 * ------------------------------------------------------------------ */

/**
 * Resolve the effective zoom strategy using the priority:
 *   1. `opts.zoomStrategy`
 *   2. `modelConfig.zoomStrategy`
 *   3. `MIDSCENE_ZOOM_STRATEGY` env var
 *   4. 'off'
 */
export function resolveZoomStrategy(
  opts: { zoomStrategy?: TZoomStrategy },
  modelConfig: IModelConfig,
): TZoomStrategy {
  if (opts.zoomStrategy) return opts.zoomStrategy;
  if (modelConfig.zoomStrategy) return modelConfig.zoomStrategy;
  const env = globalConfigManager.getEnvConfig()?.MIDSCENE_ZOOM_STRATEGY;
  if (env) return env as TZoomStrategy;
  return 'off';
}

/**
 * Pick a concrete strategy for the 'auto' value. Prefers zoomclick because
 * it has no logprobs / n>1 dependency and works on every OpenAI-compatible
 * backend. The fallback to uizoomer is only used when the caller explicitly
 * requested uizoomer via opts or modelConfig.
 */
function resolveAutoStrategy(
  requested: TZoomStrategy,
  modelConfig: IModelConfig,
): TZoomStrategy {
  if (requested !== 'auto') return requested;
  return 'zoomclick';
}

/**
 * Public wrapper: when the resolved strategy is 'off', this is a thin pass-
 * through to `AiLocateElement`. Otherwise it dispatches to the chosen
 * algorithm. Returned type is `LocateResult & { zoomTrace: ZoomTrace }`.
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

  if (strategy === 'zoomclick') {
    return runZoomClick(options);
  }
  if (strategy === 'uizoomer') {
    return runUiZoomer(options);
  }
  throw new Error(`Unknown zoom strategy: ${strategy}`);
}
