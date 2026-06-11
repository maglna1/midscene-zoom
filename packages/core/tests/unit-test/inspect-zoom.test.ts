import {
  type BboxSample,
  gaussianCropBox,
  iou,
  rectCenter,
  resolveZoomStrategy,
  spatialConsensus,
  voteBbox,
} from '@/ai-model/inspect-zoom';
import type { IModelConfig } from '@midscene/shared/env';
import { describe, expect, it, vi } from 'vitest';

type EnvModule = typeof import('@midscene/shared/env');

vi.mock('@midscene/shared/env', async (importOriginal) => {
  const actual = (await importOriginal()) as EnvModule;
  return {
    ...actual,
    globalConfigManager: {
      ...actual.globalConfigManager,
      getEnvConfigValue: vi.fn(() => undefined),
    },
  };
});

const baseModelConfig: IModelConfig = {
  modelFamily: 'qwen2.5-vl',
  modelName: 'test-model',
  modelDescription: 'test-model-desc',
  intent: 'default',
  slot: 'default',
};

describe('iou', () => {
  it('returns 1 for identical boxes', () => {
    expect(iou([0, 0, 9, 9], [0, 0, 9, 9])).toBe(1);
  });

  it('returns 0 for disjoint boxes', () => {
    expect(iou([0, 0, 9, 9], [100, 100, 109, 109])).toBe(0);
  });

  it('returns the correct ratio for partial overlap', () => {
    // A=[0,0,9,9] area=100; B=[5,0,14,9] area=100; intersection width=5, height=10 = 50
    // union = 150
    expect(iou([0, 0, 9, 9], [5, 0, 14, 9])).toBeCloseTo(50 / 150, 4);
  });
});

describe('rectCenter', () => {
  it('returns the geometric center of a rect', () => {
    expect(rectCenter({ left: 10, top: 20, width: 30, height: 40 })).toEqual({
      x: 25,
      y: 40,
    });
  });
});

describe('spatialConsensus', () => {
  it('returns 1 for a single box (perfect self-consensus)', () => {
    expect(spatialConsensus([[0, 0, 9, 9]])).toBe(1);
  });

  it('returns the mean pairwise IoU over off-diagonal pairs', () => {
    const boxes = [
      [0, 0, 9, 9],
      [0, 0, 9, 9],
      [100, 100, 109, 109],
    ] as const;
    // 3x3 grid skipping i==j → 6 off-diagonal pairs:
    //   (0,1)=A,A=1  (0,2)=A,C=0
    //   (1,0)=A,A=1  (1,2)=A,C=0
    //   (2,0)=C,A=0  (2,1)=C,A=0
    // sum = 2, mean = 2/6 ≈ 0.3333
    expect(spatialConsensus([...boxes])).toBeCloseTo(2 / 6, 4);
  });
});

describe('voteBbox', () => {
  it('throws when no samples are provided', () => {
    expect(() => voteBbox([])).toThrow(/no samples/);
  });

  it('picks the largest group, tie-broken by confidence', () => {
    const samples: BboxSample[] = [
      { bbox: [0, 0, 9, 9], avgLogprob: Math.log(0.5) },
      { bbox: [1, 1, 10, 10], avgLogprob: Math.log(0.5) }, // same group as 0
      { bbox: [100, 100, 109, 109], avgLogprob: Math.log(0.9) }, // lone
    ];
    const winner = voteBbox(samples);
    // Group 1 has 2 members; group 2 has 1.
    expect(winner.bbox[0]).toBe(0);
    expect(winner.bbox[2]).toBe(9);
    // Confidence is the mean exp(avgLogprob) of the winning group.
    expect(winner.confidence).toBeCloseTo(0.5, 4);
  });

  it('breaks ties in group size by total confidence', () => {
    const samples: BboxSample[] = [
      { bbox: [0, 0, 9, 9], avgLogprob: Math.log(0.2) },
      { bbox: [100, 100, 109, 109], avgLogprob: Math.log(0.8) },
    ];
    // Both are lone groups (size 1); the higher-confidence group wins.
    const winner = voteBbox(samples);
    expect(winner.bbox[0]).toBe(100);
  });
});

describe('gaussianCropBox', () => {
  it('throws when no samples are provided', () => {
    expect(() =>
      gaussianCropBox([], { width: 1000, height: 1000 }, 3.5, 512),
    ).toThrow(/no samples/);
  });

  it('returns a non-empty box clipped to image bounds', () => {
    const samples: BboxSample[] = [
      { bbox: [100, 100, 200, 200] },
      { bbox: [120, 110, 220, 210] },
      { bbox: [110, 90, 210, 190] },
      { bbox: [130, 100, 230, 200] },
    ];
    const [left, top, right, bottom] = gaussianCropBox(
      samples,
      { width: 1000, height: 1000 },
      3.5,
      512,
    );
    expect(left).toBeGreaterThanOrEqual(0);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(right).toBeLessThanOrEqual(1000);
    expect(bottom).toBeLessThanOrEqual(1000);
    expect(right).toBeGreaterThan(left);
    expect(bottom).toBeGreaterThan(top);
    // minCropSize=512 is enforced
    expect(right - left).toBeGreaterThanOrEqual(512);
    expect(bottom - top).toBeGreaterThanOrEqual(512);
  });

  it('expands the box when samples are widely scattered', () => {
    const samples: BboxSample[] = [
      { bbox: [10, 10, 20, 20] },
      { bbox: [800, 800, 810, 810] },
    ];
    const [left, top, right, bottom] = gaussianCropBox(
      samples,
      { width: 1000, height: 1000 },
      3.5,
      256,
    );
    expect(right - left).toBeGreaterThan(100);
    expect(bottom - top).toBeGreaterThan(100);
  });
});

describe('resolveZoomStrategy', () => {
  it("returns 'off' when no overrides are set", () => {
    expect(resolveZoomStrategy({}, baseModelConfig)).toBe('off');
  });

  it('opts > modelConfig > env > default', () => {
    expect(
      resolveZoomStrategy({ zoomStrategy: 'zoomclick' }, baseModelConfig),
    ).toBe('zoomclick');
    expect(
      resolveZoomStrategy(
        {},
        {
          ...baseModelConfig,
          zoomStrategy: 'uizoomer',
        },
      ),
    ).toBe('uizoomer');
  });
});
