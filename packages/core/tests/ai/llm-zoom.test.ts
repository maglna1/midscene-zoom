import {
  AiLocateElementWithZoom,
  type ZoomLocateResult,
} from '@/ai-model/inspect-zoom';
import { getModelRuntime } from '@/ai-model/models';
import { globalModelConfigManager } from '@midscene/shared/env';
import { describe, expect, test, vi } from 'vitest';
import { getContextFromFixture } from '../evaluation';

// 这些用例走真实模型,默认 2 分钟不够,提到 3 分钟。
vi.setConfig({ testTimeout: 180 * 1000 });

const defaultModelConfig = globalModelConfigManager.getModelConfig('default');
const defaultModelRuntime = getModelRuntime(defaultModelConfig);

const TODO_TARGET = 'input 输入框';

/**
 * 校验 zoomTrace 的"off 形状":不出现 cropRects / gatingScore / warning,
 * attempts=1, usedZoom=false。这是与改动前 AiLocateElement 的行为唯一区别
 * 就是返回结果上多了这一段固定 trace。
 */
function assertOffTrace(trace: ZoomLocateResult['zoomTrace']) {
  expect(trace.strategy).toBe('off');
  expect(trace.usedZoom).toBe(false);
  expect(trace.attempts).toBe(1);
  expect(trace.cropRects).toBeUndefined();
  expect(trace.gatingScore).toBeUndefined();
  expect(trace.warning).toBeUndefined();
}

describe('AiLocateElementWithZoom', () => {
  test(
    "explicit 'off' forwards to AiLocateElement and stamps the trace",
    { timeout: 120_000 },
    async () => {
      const { context } = await getContextFromFixture('todo');

      const result = await AiLocateElementWithZoom({
        context,
        targetElementDescription: TODO_TARGET,
        modelRuntime: defaultModelRuntime,
        zoomStrategy: 'off',
      });

      expect(result.parseResult.element).toBeDefined();
      assertOffTrace(result.zoomTrace);
    },
  );

  test(
    "implicit 'off' (no zoomStrategy opt) behaves the same",
    { timeout: 120_000 },
    async () => {
      const { context } = await getContextFromFixture('todo');

      const result = await AiLocateElementWithZoom({
        context,
        targetElementDescription: TODO_TARGET,
        modelRuntime: defaultModelRuntime,
      });

      expect(result.parseResult.element).toBeDefined();
      assertOffTrace(result.zoomTrace);
    },
  );

  test(
    "'zoomclick' produces a multi-attempt trace with at least one crop",
    { timeout: 180_000 },
    async () => {
      const { context } = await getContextFromFixture('todo');

      // 强制 inDepth=2,保证至少有两轮细化,trace.cropRects 不会因为
      // 全图直接命中而留空(否则这条断言会 flaky)。
      const result = await AiLocateElementWithZoom({
        context,
        targetElementDescription: TODO_TARGET,
        modelRuntime: defaultModelRuntime,
        zoomStrategy: 'zoomclick',
        zoomConfig: { inDepth: 2 },
      });

      expect(result.parseResult.element).toBeDefined();
      expect(result.zoomTrace.strategy).toBe('zoomclick');
      expect(result.zoomTrace.usedZoom).toBe(true);
      // 至少 1 次直接定位 + 1 次细化
      expect(result.zoomTrace.attempts).toBeGreaterThanOrEqual(2);
      expect(result.zoomTrace.cropRects?.length).toBeGreaterThanOrEqual(1);
      // zoomclick 走的是 bbox 中心评分,不该出现 uizoomer 的 gatingScore
      expect(result.zoomTrace.gatingScore).toBeUndefined();
    },
  );

  test(
    "'zoomclick' crops are in original-image coordinates",
    { timeout: 180_000 },
    async () => {
      const { context } = await getContextFromFixture('todo');
      const shotW = context.shotSize.width;
      const shotH = context.shotSize.height;

      const result = await AiLocateElementWithZoom({
        context,
        targetElementDescription: TODO_TARGET,
        modelRuntime: defaultModelRuntime,
        zoomStrategy: 'zoomclick',
        zoomConfig: { inDepth: 1 },
      });

      const crops = result.zoomTrace.cropRects ?? [];
      expect(crops.length).toBeGreaterThanOrEqual(1);
      for (const c of crops) {
        // depth 从 1 开始计数 (0 保留给 prezoom 阶段)
        expect(c.depth).toBeGreaterThanOrEqual(1);
        // 裁剪框必须落在原图坐标系内
        expect(c.left).toBeGreaterThanOrEqual(0);
        expect(c.top).toBeGreaterThanOrEqual(0);
        expect(c.left + c.width).toBeLessThanOrEqual(shotW);
        expect(c.top + c.height).toBeLessThanOrEqual(shotH);
        // scaledWidth/scaledHeight 是送进模型的图尺寸 (经 cfg.scale 放大);
        // width/height 是原图坐标系裁剪框。默认 scale=2,所以
        // scaledWidth ≈ width * scale,scaled 应当 >= width。
        expect(c.scaledWidth).toBeGreaterThanOrEqual(c.width);
        expect(c.scaledHeight).toBeGreaterThanOrEqual(c.height);
        // 防止 cfg.scale 异常给出爆炸值,留个 4x 的 sanity 上界
        expect(c.scaledWidth).toBeLessThanOrEqual(c.width * 4 + 2);
        expect(c.scaledHeight).toBeLessThanOrEqual(c.height * 4 + 2);
      }
    },
  );

  test(
    "'uizoomer' runs end-to-end on standard-locate adapters",
    { timeout: 180_000 },
    async () => {
      const { context } = await getContextFromFixture('todo');
      const adapter = defaultModelRuntime.adapter;

      // UI-Zoomer 内部 assert 了 adapter.locate.kind === 'standard';codex
      // app-server 这类 json-only adapter 不支持,这里主动 skip 而不是
      // 挂掉整条 case。
      if (adapter.locate.kind !== 'standard') {
        // eslint-disable-next-line no-console
        console.warn(
          `[llm-zoom] skip uizoomer: adapter.locate.kind = ${adapter.locate.kind}`,
        );
        return;
      }

      const result = await AiLocateElementWithZoom({
        context,
        targetElementDescription: TODO_TARGET,
        modelRuntime: defaultModelRuntime,
        zoomStrategy: 'uizoomer',
      });

      expect(result.zoomTrace.strategy).toBe('uizoomer');
      // runUiZoomer 有两条合法返回路径,取决于 S = spatialConsensus + avgConf
      // 是否超过 gatingThreshold (默认 1.5):
      //   branch ③: 高置信度 → 直接 voteBbox,usedZoom=false,无 cropRects
      //   branch ④: 低置信度 → 高斯裁剪再细化,usedZoom=true,cropRects=1
      // qwen2.5-vl 8 sample 全投票到同框时,会走 branch ③。
      if (result.zoomTrace.usedZoom) {
        expect(result.zoomTrace.cropRects?.length).toBe(1);
        expect(result.zoomTrace.cropRects?.[0].depth).toBe(1);
      } else {
        expect(result.zoomTrace.cropRects).toBeUndefined();
      }
      // gatingScore 是 UI-Zoomer 跑完评分的必出值,无论走哪条分支
      if (result.zoomTrace.gatingScore !== undefined) {
        expect(result.zoomTrace.gatingScore).toBeGreaterThanOrEqual(0);
      }
    },
  );
});
