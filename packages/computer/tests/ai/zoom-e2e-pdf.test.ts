/**
 * zoomclick 真实点击 PDF 书签的端到端烟雾测试。
 *
 * 与同目录的 zoom.test.ts (wiring test) 不同:那个只验证 env / strategy /
 * zoomTrace 字段在各层之间的透传,不动鼠标、不真正找东西。本测试在同样的
 * MIDSCENE_ZOOM_STRATEGY=zoomclick 接线上,真实调用 aiLocate + aiTap +
 * aiAssert,跑通 Adobe Acrobat 里 PDF 书签的点击 → 跳页流程。
 *
 * 与同目录的 zoom-e2e-qos.test.ts 平行:那个跑 NCE 桌面应用的 QoS 入口点击,
 * 验证同样的 zoomclick 路径在不同目标窗口下都能工作。
 *
 * 注意 —— 这是单机烟雾测试,不是 CI 测试:
 *   - 依赖一台 Windows 机器上 Adobe Acrobat / Reader 已经打开,焦点在前
 *   - 依赖屏幕上有目标 PDF 文档,侧边栏里有 "Experiments" 章节书签
 *     (该章节的页内标题是 "4 实验")
 *   - 不会把 Acrobat 切到前台 —— 如果用户焦点在别的 app 上,截图会拍错地方
 *     导致定位失败
 *
 * 怎么跑(本地手动):
 *   1. 打开目标 PDF,让 Acrobat 窗口获得焦点
 *   2. 在仓库根或 packages/computer 下执行:
 *        MIDSCENE_ZOOM_E2E=1 npx vitest run tests/ai/zoom-e2e-pdf.test.ts
 *   3. 预期 1/1 通过,约 30–60s(zoomclick 多次 LLM 调用,全局 3 分钟超时够用)
 *
 * CI 行为:MIDSCENE_ZOOM_E2E 未设 + 非 win32,describe.runIf + skipIf
 * 会让整个 suite 跳过,不会失败。
 *
 * 怎么确认 zoomclick 真的触发了:挂 agent.onDumpUpdate,从
 * dump.tasks[].log.dump.taskInfo.zoomTrace 读 strategy / attempts /
 * usedZoom / cropRects。strategy === 'zoomclick' 且 attempts >= 1
 * 即可证明 Service.locate 走的是 AiLocateElementWithZoom 而不是默认的
 * AiLocateElement。详见 zoom.test.ts 同款 trace 抓取方式。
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
  'ComputerAgent zoomclick e2e: real PDF bookmark click',
  () => {
    useZoomEnvLifecycle();

    it('zoomclick 找到并点击 Acrobat 里的 Experiments 书签,跳到 4 实验 章节', async () => {
      // 走 env 注入,避免触发 ModelConfigManager 的 isolated mode
      // (跟 zoom.test.ts:93 同款)
      process.env[ZOOM_ENV_KEY] = 'zoomclick';

      const device = new ComputerDevice({});
      // 不传 modelConfig,让 agent 走 globalModelConfigManager,
      // 保留用户 .env 里的 MIDSCENE_MODEL_BASE_URL / API_KEY
      const agent = new ComputerAgent(device, {});

      // 抓取 dump 用于验证 zoomclick 真的被触发了
      let lastExecDump: ExecutionDumpShape | null = null;
      agent.onDumpUpdate = (_dumpStr: string, execDump: unknown) => {
        lastExecDump = execDump as ExecutionDumpShape;
      };

      await device.connect();

      // 1. 定位书签。fail-fast:aiLocate 找不到会抛
      //    (runPlans 抛错,见 packages/core/src/agent/agent.ts:543-560)。
      //    走到下面这行就说明 zoomclick 真的找着了 Acrobat 侧边栏里
      //    那个文字很小的书签目标 —— 这次烟雾测试就值了。
      const rect = await agent.aiLocate(
        "the 'Experiments' chapter bookmark in the PDF bookmark sidebar",
      );
      expect(rect, 'aiLocate should return a non-empty rect').toBeDefined();

      // 2. 点击。故意不传 rect 让 aiTap 内部重跑一次带 zoomclick 的
      //    locate —— 这样才能真正跑到 zoomclick 的执行路径(否则传
      //    rect 进去就绕过了 locate,等于只测了点击不测 zoom)。
      await agent.aiTap(
        "the 'Experiments' chapter bookmark in the PDF bookmark sidebar",
      );

      // 3. 验证页面真的跳了。Acrobat 跳转是异步的;aiAssert 是 LLM 调用,
      //    自身对短延迟有容忍(会重试几次再断言),通常够用。
      //    如果后续 flaky,改成更松的 "the page heading contains '4 实验'"。
      await agent.aiAssert("the page top heading says '4 实验'");

      // 4. 验证 zoomclick 真的生效。从 dump.tasks[].log.dump.taskInfo
      //    抓最近一次 locate 的 zoomTrace,断言 strategy === 'zoomclick'
      //    且 attempts >= 1。这条过得了 = Service.locate 真的走了
      //    AiLocateElementWithZoom,而不是 fallback 到 AiLocateElement。
      const tasks = lastExecDump?.tasks ?? [];
      const locateTask = tasks.find(
        (t) =>
          t.log?.dump?.type === 'locate' && t.log?.dump?.taskInfo?.zoomTrace,
      );
      const zoomTrace = locateTask?.log?.dump?.taskInfo?.zoomTrace;
      expect(
        zoomTrace,
        'expected taskInfo.zoomTrace to be defined (proves zoomclick was wired through)',
      ).toBeDefined();
      expect(zoomTrace?.strategy).toBe('zoomclick');
      expect(zoomTrace?.attempts ?? 0).toBeGreaterThanOrEqual(1);
    });
  },
);
