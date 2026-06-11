import {
  MIDSCENE_ZOOM_STRATEGY,
  globalModelConfigManager,
} from '@midscene/shared/env';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComputerAgent, ComputerDevice } from '../../src';

vi.setConfig({ testTimeout: 180 * 1000 });

/**
 * Computer use 接入 zoom 的端到端验证。
 *
 * 链:ComputerAgent.aiLocate → task-builder → Service.locate
 *   → AiLocateElementWithZoom(...)
 *
 * 用 process.env.MIDSCENE_ZOOM_STRATEGY 注入策略,在
 * dump.tasks[].log.dump.taskInfo.zoomTrace 验证 (a) 开关真的透传到了
 * service 层 (b) AiLocateElementWithZoom 真的跑了,而不是 fallback 回
 * AiLocateElement (off 路径)。
 *
 * 注意 1:不能用 modelConfig.zoomStrategy 注入 —— agent 的
 * ModelConfigManager 在收到 modelConfig 时会进入 isolated mode,
 * 整个替换 env 的模型配置(MIDSCENE_MODEL_BASE_URL 等丢失),
 * LLM 立刻报错(参见 packages/shared/src/env/model-config-manager.ts:39-40)。
 * env 路径走 globalModelConfigManager.getAllEnvConfig(),与 user
 * 正常使用时一致,不会踩这个坑。
 *
 * 注意 2:globalModelConfigManager 是 singleton,modelConfigMap 在首次
 * getModelConfig() 后被缓存。改 process.env 不会让它重读。每个 test
 * 在 beforeEach 调 clearModelConfigMap()(非 isolated 模式才允许,
 * 我们没传 modelConfig,合法)。否则 test 1 缓存的 zoomclick 会污染
 * test 2(env 已 delete 但 cache 里还是 zoomclick)。
 *
 * 注意 3:onDumpUpdate 是 setter,不是方法调用 —— agent.onDumpUpdate = (str, dump) => {}。
 * 注意 4:ServiceDump 存放在 task.log.dump 里(参见
 * packages/core/src/agent/task-builder.ts:447 task.log = { dump, ... }),
 * 不是 task.dump。task 自己没有 .dump 属性。
 *
 * 故意不 import @midscene/core 里的 IExecutionDump / ExecutionDump —
 * 它们的 type re-export 在 project references 下解析不到,所以下面
 * 直接用 unknown 捕获 dump 引用,断言时再 narrowing。测试要验的是运行时
 * 行为,不是类型。
 */

interface ZoomTraceShape {
  strategy: string;
  attempts: number;
  usedZoom?: boolean;
  cropRects?: unknown[];
  gatingScore?: number;
  warning?: string;
}

interface ServiceDumpShape {
  type?: string;
  taskInfo?: { zoomTrace?: ZoomTraceShape };
}

interface ExecutionTaskShape {
  // ExecutionTask 自己没有 .dump 属性。ServiceDump 存放在 task.log.dump
  // 里(参见 task-builder.ts:447 task.log = { dump, rawResponse, ... })。
  log?: { dump?: ServiceDumpShape };
}

interface ExecutionDumpShape {
  tasks: ExecutionTaskShape[];
}

const ZOOM_ENV_KEY = MIDSCENE_ZOOM_STRATEGY;

describe('ComputerAgent with zoom', () => {
  let savedZoomEnv: string | undefined;

  beforeEach(() => {
    savedZoomEnv = process.env[ZOOM_ENV_KEY];
    // 见上方"注意 2":清掉 singleton 的 modelConfigMap 缓存,让下一次
    // getModelConfig() 重新从 process.env 读取。否则 test 1 设的
    // zoomclick 会被缓存住,污染 test 2(env 已 delete 但 cache 里还是 zoomclick)。
    globalModelConfigManager.clearModelConfigMap();
  });

  afterEach(() => {
    // 还原 env,避免污染后续测试 / 进程
    if (savedZoomEnv === undefined) {
      delete process.env[ZOOM_ENV_KEY];
    } else {
      process.env[ZOOM_ENV_KEY] = savedZoomEnv;
    }
  });

  it('MIDSCENE_ZOOM_STRATEGY=zoomclick propagates into taskInfo.zoomTrace on aiLocate', async () => {
    // 走 env 注入,避免触发 ModelConfigManager 的 isolated mode
    process.env[ZOOM_ENV_KEY] = 'zoomclick';

    const device = new ComputerDevice({});
    // 不传 modelConfig,让 agent 走 globalModelConfigManager,
    // 保留用户 .env 里的 MIDSCENE_MODEL_BASE_URL / API_KEY
    const agent = new ComputerAgent(device, {});

    let lastExecDump: ExecutionDumpShape | null = null;
    agent.onDumpUpdate = (_dumpStr: string, execDump: unknown) => {
      lastExecDump = execDump as ExecutionDumpShape;
    };

    await device.connect();

    // aiLocate 不会动鼠标,只返回坐标。目标选个宽松的:屏幕上任意
    // 可见文本,这样不依赖具体桌面布局。失败也无所谓 —— 我们
    // 主要看 dump.taskInfo.zoomTrace。
    try {
      await agent.aiLocate('any visible text on the screen');
    } catch {
      // locate 失败不要紧:Service.locate 写 taskInfo 后再做错误检查
      // (service/index.ts:166-168),所以即使抛了,dump 里也可能有
      // taskInfo(只要错误来自 parseResult 而非更早的 crop 之类)。
      // cropByCenter 等早于 dump 写入的错误就拿不到 —— 见下方诊断。
    }

    // 找到最近一次 locate 任务的 dump。注意 dump 在 task.log.dump,
    // 不在 task.dump(参见上方"注意 4")。
    const tasks = lastExecDump?.tasks ?? [];
    const locateTask = tasks.find(
      (t) => t.log?.dump?.type === 'locate' && t.log?.dump?.taskInfo,
    );

    if (!locateTask) {
      // eslint-disable-next-line no-console
      console.log(
        '[zoom-diag zoomclick] no locate task with dump found. tasks=',
        tasks.length,
        '| types=',
        tasks.map((t) => t.log?.dump?.type ?? '?'),
      );
    }

    expect(
      locateTask,
      'expected a locate task with dump in the executor dump',
    ).toBeDefined();

    const zoomTrace = locateTask?.log?.dump?.taskInfo?.zoomTrace;

    // 核心断言:wiring 通了,strategy 真的是 zoomclick
    expect(
      zoomTrace,
      'expected taskInfo.zoomTrace to be defined',
    ).toBeDefined();
    expect(zoomTrace?.strategy).toBe('zoomclick');
    // 至少一次 direct locate
    expect(zoomTrace?.attempts).toBeGreaterThanOrEqual(1);
  }, 180_000);

  it("default (no MIDSCENE_ZOOM_STRATEGY) stays at 'off'", async () => {
    // 反向断言:清掉 env 后,dump.taskInfo.zoomTrace 应当是 undefined
    // (对应 service/index.ts:139 那行
    // `zoomTrace && zoomTrace.strategy !== 'off' ? { zoomTrace } : {}`)。
    // 配合 beforeEach 的 clearModelConfigMap,确保 modelConfigMap 不残留
    // test 1 的 zoomclick。
    delete process.env[ZOOM_ENV_KEY];

    const device = new ComputerDevice({});
    const agent = new ComputerAgent(device, {});

    let lastExecDump: ExecutionDumpShape | null = null;
    agent.onDumpUpdate = (_dumpStr: string, execDump: unknown) => {
      lastExecDump = execDump as ExecutionDumpShape;
    };

    await device.connect();

    try {
      await agent.aiLocate('any visible text on the screen');
    } catch {
      // 同上
    }

    const tasks = lastExecDump?.tasks ?? [];
    const locateTask = tasks.find(
      (t) => t.log?.dump?.type === 'locate' && t.log?.dump?.taskInfo,
    );

    if (!locateTask) {
      // eslint-disable-next-line no-console
      console.log(
        '[zoom-diag off] no locate task with dump found. tasks=',
        tasks.length,
        '| types=',
        tasks.map((t) => t.log?.dump?.type ?? '?'),
      );
    }

    expect(
      locateTask,
      'expected a locate task with dump in the executor dump',
    ).toBeDefined();
    expect(locateTask?.log?.dump?.taskInfo?.zoomTrace).toBeUndefined();
  }, 180_000);
});
