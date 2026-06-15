/**
 * Computer use zoom 测试共享层。
 *
 * 三个测试文件 (zoom.test.ts / zoom-e2e-pdf.test.ts / zoom-e2e-qos.test.ts)
 * 都依赖同样的:
 *   - dump narrowing 类型 (ZoomTraceShape 等),因为 @midscene/core 里的
 *     IExecutionDump / ExecutionDump 在 project references 下解析不到,
 *     故意用 unknown 捕获再 narrowing (见 zoom.test.ts "注意" 注释)
 *   - env 注入开关常量 (MIDSCENE_ZOOM_STRATEGY)
 *   - beforeEach/afterEach 生命周期:保存 / 还原 env,清
 *     globalModelConfigManager 的 singleton 缓存
 *
 * 集中在这里,避免三份重复 + schema 漂移。
 *
 * 注意:useZoomEnvLifecycle 必须在 describe() 回调**第一行**调用,因为
 * beforeEach / afterEach 是 scope-bound 的;在模块顶层调会落到 root scope,
 * 跟具体 describe 解耦,反而出错。
 */

import {
  MIDSCENE_ZOOM_STRATEGY,
  globalModelConfigManager,
} from '@midscene/shared/env';
import { afterEach, beforeEach } from 'vitest';

// ===== 类型(原本在 zoom.test.ts / zoom-e2e.test.ts 各定义一份) =====

export interface ZoomTraceShape {
  strategy: string;
  attempts: number;
  usedZoom?: boolean;
  cropRects?: unknown[];
  gatingScore?: number;
  warning?: string;
}

export interface ServiceDumpShape {
  type?: string;
  taskInfo?: { zoomTrace?: ZoomTraceShape };
}

export interface ExecutionTaskShape {
  // ExecutionTask 自己没有 .dump 属性。ServiceDump 存放在 task.log.dump
  // 里(参见 packages/core/src/agent/task-builder.ts:447
  // task.log = { dump, rawResponse, ... })。
  log?: { dump?: ServiceDumpShape };
}

export interface ExecutionDumpShape {
  tasks: ExecutionTaskShape[];
}

// ===== 常量 =====

export const ZOOM_ENV_KEY = MIDSCENE_ZOOM_STRATEGY;

// ===== 生命周期 =====

/**
 * 注册 zoom env 测试所需的两套钩子:
 *   - beforeEach: 保存当前 env 值,清 modelConfigMap 缓存
 *   - afterEach:  还原 env(避免污染后续测试 / 进程)
 *
 * 必须在 describe(...) 回调内部调用。
 */
export function useZoomEnvLifecycle() {
  let savedZoomEnv: string | undefined;

  beforeEach(() => {
    savedZoomEnv = process.env[ZOOM_ENV_KEY];
    // 见 zoom.test.ts "注意 2":singleton 的 modelConfigMap 在首次
    // getModelConfig() 后被缓存,改 process.env 不会让它重读。test 1
    // 设的 zoomclick 会污染 test 2(env 已 delete 但 cache 里还是
    // zoomclick),所以每个 test 前显式清掉。
    globalModelConfigManager.clearModelConfigMap();
  });

  afterEach(() => {
    if (savedZoomEnv === undefined) {
      delete process.env[ZOOM_ENV_KEY];
    } else {
      process.env[ZOOM_ENV_KEY] = savedZoomEnv;
    }
  });
}
