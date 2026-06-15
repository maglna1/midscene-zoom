/**
 * zoomclick 真实点击 NCE 应用 QoS 入口的端到端烟雾测试。
 *
 * 与同目录的 zoom.test.ts (wiring test) 不同:那个只验证 env / strategy /
 * zoomTrace 字段在各层之间的透传,不动鼠标、不真正找东西。本测试在同样的
 * MIDSCENE_ZOOM_STRATEGY=zoomclick 接线上,真实调用 aiLocate + aiTap +
 * aiAssert,跑通 NCE 桌面应用左下方导航里 QoS 入口的点击 → 面板展开流程。
 *
 * 与同目录的 zoom-e2e-pdf.test.ts 平行:那个跑 Acrobat 的 PDF 书签跳转,
 * 验证同样的 zoomclick 路径在不同目标窗口下都能工作。
 *
 * 选择这个目标的理由:
 *   - NCE 左下导航的 "QoS" 字面小、密集排布,正是 zoomclick 的典型应用场景
 *     —— 默认单次 grounding 在这种目标上经常偏到相邻项
 *   - 点击后出现的面板里包含 "Interface / Direction / Bandwidth Limit" 等
 *     可识别文本,适合用 aiAssert 兜底验证点击真的进入了目标页
 *
 * 注意 —— 这是单机烟雾测试,不是 CI 测试:
 *   - 依赖一台 Windows 机器上 NCE 桌面应用已经打开,焦点在前
 *   - 不会把目标 app 切到前台 —— 如果用户焦点在别的 app 上,截图会拍错地方
 *     导致定位失败
 *
 * 怎么跑(本地手动):
 *   1. 打开 NCE,让其窗口获得焦点
 *   2. 在仓库根或 packages/computer 下执行:
 *        MIDSCENE_ZOOM_E2E=1 npx vitest run tests/ai/zoom-e2e-qos.test.ts
 *   3. 预期 1/1 通过,约 30–90s(zoomclick 多次 LLM 调用,全局 3 分钟超时够用)
 *
 * CI 行为:MIDSCENE_ZOOM_E2E 未设 + 非 win32,describe.runIf + skipIf
 * 会让整个 suite 跳过,不会失败。
 *
 * 怎么确认 zoomclick 真的触发了:挂 agent.onDumpUpdate,从
 * dump.tasks[].log.dump.taskInfo.zoomTrace 读 strategy / attempts /
 * usedZoom / cropRects。这个 it 内部有 2 次 aiLocate + 1 次 aiAssert,
 * attempts 单次 locate 应该累计到 direct(1) + patch(patchSize*patchSize=4)
 * + refine(<=inDepth=3) ≈ 8,所以断言 >= 5 (1+4 即满足)。
 */

import { describe, expect, it, vi } from 'vitest';
import { ComputerAgent, ComputerDevice } from '../../src';
import {
  type ExecutionDumpShape,
  ZOOM_ENV_KEY,
  useZoomEnvLifecycle,
} from './zoom-helpers';

// zoomclick 路径下要跑多次 LLM 调用,默认 5s vitest timeout 不够。
// 全局 vitest.config.ts:48 已经设了 3 分钟,这里只做文件级 hint,
// 让 IDE 跳到这里时也知道这个测试慢。
vi.setConfig({ testTimeout: 180 * 1000 });

describe
  .runIf(process.platform === 'win32')
  .skipIf(!process.env.MIDSCENE_ZOOM_E2E)(
  'ComputerAgent zoomclick e2e: real NCE QoS menu click',
  () => {
    useZoomEnvLifecycle();

    it('zoomclick 找到并点击 NCE 左下方导航里的 QoS,显示 Interface / Direction / Bandwidth Limit 等标签', async () => {
      // 走 env 注入,避免触发 ModelConfigManager 的 isolated mode
      // (跟 zoom.test.ts:93 同款)
      process.env[ZOOM_ENV_KEY] = 'zoomclick';

      const device = new ComputerDevice({});
      const agent = new ComputerAgent(device, {});

      // 抓 dump 用于 trace 验证
      let lastExecDump: ExecutionDumpShape | null = null;
      agent.onDumpUpdate = (_dumpStr: string, execDump: unknown) => {
        lastExecDump = execDump as ExecutionDumpShape;
      };

      await device.connect();

      // 1. 定位 QoS。QPS / QoS 字面小且在 NCE 左下导航里,正是 zoomclick
      //    的典型应用场景。如果用户在主屏幕而不是 NCE 窗口里,会拍错地方,
      //    测试会失败 —— 这是符合预期的(说明 focus 没切到目标 app)。
      const rect = await agent.aiLocate(
        "the 'QoS' menu item in the bottom-left navigation of the NCE interface",
      );
      expect(rect, 'aiLocate should return a non-empty rect').toBeDefined();

      // 2. 点击。故意不传 rect 让 aiTap 内部重跑一次带 zoomclick 的 locate。
      await agent.aiTap(
        "the 'QoS' menu item in the bottom-left navigation of the NCE interface",
      );

      // 3. 验证 QoS 面板真的打开 —— 左下方应该出现 Interface / Direction /
      //    Bandwidth Limit 等标签。如果 NCE UI 有差异,把这句改松:
      //    "the QoS configuration panel is shown in the bottom-left area"。
      await agent.aiAssert(
        'the QoS properties panel in the bottom-left shows labels including Interface, Direction, and Bandwidth Limit',
      );

      // 4. 验证 zoomclick 真的触发了 —— 断言 zoomTrace.strategy 与 attempts。
      //    取最后一次 locate 的 zoomTrace(因为前面 aiLocate 和 aiTap 都
      //    会触发 Service.locate),任意一次的 trace 满足条件即可。
      const tasks = lastExecDump?.tasks ?? [];
      const locateTasks = tasks.filter(
        (t) =>
          t.log?.dump?.type === 'locate' && t.log?.dump?.taskInfo?.zoomTrace,
      );
      expect(
        locateTasks.length,
        'expected at least one locate task with zoomTrace',
      ).toBeGreaterThanOrEqual(1);
      const lastLocate = locateTasks[locateTasks.length - 1];
      const zoomTrace = lastLocate?.log?.dump?.taskInfo?.zoomTrace;
      expect(zoomTrace?.strategy).toBe('zoomclick');
      // zoomclick 至少要有 1 次 direct + 4 次 patch = 5 次 attempts
      expect(zoomTrace?.attempts ?? 0).toBeGreaterThanOrEqual(5);
    });
  },
);
