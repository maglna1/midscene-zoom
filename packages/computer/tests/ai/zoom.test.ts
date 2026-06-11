import { describe, expect, it, vi } from 'vitest';
import { ComputerAgent, ComputerDevice } from '../../src';

vi.setConfig({ testTimeout: 180 * 1000 });

/**
 * Computer use 接入 zoom 的端到端验证。
 *
 * 链:ComputerAgent.aiLocate → task-builder → Service.locate
 *   → AiLocateElementWithZoom(...)
 *
 * 通过 modelConfig.zoomStrategy 注入策略,在 dump.taskInfo.zoomTrace
 * 验证 (a) 开关真的透传到了 service 层 (b) AiLocateElementWithZoom
 * 真的跑了,而不是 fallback 回 AiLocateElement (off 路径)。
 *
 * 故意不 import @midscene/core 里的 IExecutionDump / ExecutionDump —
 * 它们的 type re-export 在 project references 下解析不到,所以下面
 * 直接用 any 捕获 dump 引用,断言时再 narrowing。测试要验的是运行时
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
  dump?: ServiceDumpShape;
}

interface ExecutionDumpShape {
  tasks: ExecutionTaskShape[];
}

describe('ComputerAgent with zoom', () => {
  it('modelConfig.zoomStrategy flows into taskInfo.zoomTrace on aiLocate', async () => {
    const device = new ComputerDevice({});
    const agent = new ComputerAgent(device, {
      // TModelConfig = Record<string, string|number>,直接放进去
      // 即可被 Service.locate 透传
      modelConfig: {
        zoomStrategy: 'zoomclick',
      },
    });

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
      // locate 失败不要紧,taskInfo 仍会被写入 dump(参见
      // service/index.ts Service.locate 写入 taskInfo 后再做
      // 错误检查)。下面从 dump 里读。
    }

    // 找到最近一次 locate 任务的 dump。
    const tasks = lastExecDump?.tasks ?? [];
    const locateTask = tasks.find(
      (t) => t.dump && t.dump.type === 'locate' && t.dump.taskInfo,
    );

    expect(
      locateTask,
      'expected at least one locate task in dump',
    ).toBeDefined();

    const zoomTrace = locateTask?.dump?.taskInfo?.zoomTrace;

    // 核心断言:wiring 通了,strategy 真的是 zoomclick
    expect(
      zoomTrace,
      'expected taskInfo.zoomTrace to be defined',
    ).toBeDefined();
    expect(zoomTrace?.strategy).toBe('zoomclick');
    // 至少一次 direct locate
    expect(zoomTrace?.attempts).toBeGreaterThanOrEqual(1);
  }, 180_000);

  it("default (no zoomStrategy in modelConfig) stays at 'off'", async () => {
    // 反向断言:不传 zoomStrategy 时,dump.taskInfo.zoomTrace
    // 应当是 undefined(对应 service/index.ts 那行
    // `zoomTrace && zoomTrace.strategy !== 'off' ? { zoomTrace } : {}`)。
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
      (t) => t.dump && t.dump.type === 'locate' && t.dump.taskInfo,
    );

    expect(locateTask).toBeDefined();
    expect(locateTask?.dump?.taskInfo?.zoomTrace).toBeUndefined();
  }, 180_000);
});
