/**
 * 任务栏 deepLocate e2e 烟雾测试。
 *
 * 目的:验证 agent.aiTap(prompt, { deepLocate: true }) 在真实 Windows
 * 桌面上能成功点击任务栏的 Windows 开始按钮,以及紧跟其后的普通
 * agent.aiTap(prompt) 能成功点击任务栏上 Microsoft Edge 的 pin。
 * 同时通过 agent.onDumpUpdate 断言 Win 那个 locate task 的
 * dump.deepLocate === true、Edge 那个 falsy。
 *
 * 与同目录 zoom-e2e-*.test.ts 的区别:那个跑的是
 * MIDSCENE_ZOOM_STRATEGY=zoomclick 这条链路(验 ZoomTrace);本测试
 * 跑的是 aiTap 显式 deepLocate: true 这条链路(验 dump.deepLocate)。
 *
 * 注意 —— 这是单机烟雾测试,不是 CI 测试:
 *   - 依赖一台 Windows 机器,任务栏上有 Microsoft Edge 的 pin
 *   - 不会把任务栏 / Edge 切到前台 —— 如果用户焦点在别的 app 上,
 *     截图会拍错地方导致定位失败
 *
 * 怎么跑(本地手动):
 *   1. 确保任务栏上有 Edge pin(Win11 默认有)
 *   2. 在仓库根或 packages/computer 下执行:
 *        MIDSCENE_TASKBAR_E2E=1 npx vitest run tests/ai/taskbar-deep-locate.test.ts
 *   3. 预期 1/1 通过,约 30~90s(deepLocate 多次 LLM 调用,180s 全局超时够用)
 *
 * CI 行为:未设 MIDSCENE_TASKBAR_E2E 或非 win32,describe.runIf +
 * skipIf 会让整个 suite 跳过,不会失败。
 *
 * 怎么确认 deepLocate 真的触发了:挂 agent.onDumpUpdate,从
 * dump.tasks[].log.dump.deepLocate 读布尔值,匹配 Win / Edge prompt
 * 区分两次 aiTap。Win 那次 === true,Edge 那次 falsy。
 */

import { sleep } from '@midscene/core/utils';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { ComputerAgent, ComputerDevice } from '../../src';
import type { ExecutionDumpShape } from './zoom-helpers';

// deepLocate 路径下要跑多次 LLM 调用,默认 5s vitest timeout 不够。
// 全局 vitest.config.ts:48 已经设了 3 分钟,这里只做文件级 hint,
// 让 IDE 跳到这里时也知道这个测试慢。
vi.setConfig({ testTimeout: 180 * 1000 });

describe
  .runIf(process.platform === 'win32')
  .skipIf(!process.env.MIDSCENE_TASKBAR_E2E)(
  'ComputerAgent deepLocate e2e: taskbar click flow',
  () => {
    let agent: ComputerAgent;
    let lastExecDump: ExecutionDumpShape | null = null;

    beforeAll(async () => {
      const device = new ComputerDevice({});
      agent = new ComputerAgent(device, {
        aiActionContext:
          'You are controlling a Windows desktop computer. This is a test environment. The taskbar shows a Windows start button on the left and a Microsoft Edge pin icon nearby.',
      });

      // 抓 dump 用于 deepLocate 字段验证
      agent.onDumpUpdate = (_dumpStr: string, execDump: unknown) => {
        lastExecDump = execDump as ExecutionDumpShape;
      };

      await device.connect();
    });

    it(
      'click Windows start button (deepLocate: true) then click Edge taskbar pin',
      async () => {
        // 1. 点 Win 开始按钮 —— 走 deepLocate 路径,section-locator +
        //    2x 放大。dump 里这次 locate task 的 deepLocate === true。
        await agent.aiTap(
          'Windows start button on the left side of the taskbar',
          { deepLocate: true },
        );

        // 2. 等开始菜单动画完成。Win11 默认开始菜单浮在任务栏之上,
        //    不会遮住 Edge pin,但需要几百毫秒让菜单完全渲染。
        //    实测 1500ms 够;不够再调。
        await sleep(1500);

        // 3. 点任务栏上 Edge 的 pin —— 普通 locate,不走 deepLocate。
        //    dump 里这次 locate task 的 deepLocate 是 falsy / undefined。
        await agent.aiTap('Microsoft Edge icon pinned on the taskbar');

        // 4. 兜底验证 Edge 真的启动了。不指定窗口细节(标签栏、地址栏
        //    等),让 LLM 自适应 Edge 不同版本的 UI 变化。
        await agent.aiAssert('Microsoft Edge window is visible on the desktop');

        // 5. dump 字段验证 —— 这是这次测试的核心断言。覆盖 spec 里
        //    三个 scenario:
        //      - Win 那次 aiTap 走 deepLocate,dump.deepLocate === true
        //      - Edge 那次 aiTap 不走 deepLocate,dump.deepLocate falsy
        //      - dump 里确实记录了这两个 prompt(没被静默吞掉)
        //
        //    ServiceDumpShape 在 zoom-helpers 里只列了 zoom 测试用到的
        //    字段(type / taskInfo)。deepLocate 和 userQuery 在运行时
        //    存在,但静态类型没声明,所以这里把 lastExecDump cast 一次,
        //    下面的字段访问就跟 brief 完全一致。
        const dump = lastExecDump as unknown as {
          tasks: Array<{
            log?: {
              dump?: {
                type?: string;
                userQuery?: { element?: string };
                deepLocate?: boolean;
              };
            };
          }>;
        } | null;
        const tasks = dump?.tasks ?? [];
        const locateTasks = tasks.filter((t) => t.log?.dump?.type === 'locate');
        const winTask = locateTasks.find((t) =>
          String(t.log?.dump?.userQuery?.element ?? '').includes(
            'Windows start button',
          ),
        );
        const edgeTask = locateTasks.find((t) =>
          String(t.log?.dump?.userQuery?.element ?? '').includes(
            'Microsoft Edge',
          ),
        );

        expect(
          winTask,
          'expected locate dump for "Windows start button" prompt',
        ).toBeDefined();
        expect(
          edgeTask,
          'expected locate dump for "Microsoft Edge" prompt',
        ).toBeDefined();
        expect(
          winTask?.log?.dump?.deepLocate,
          'Win tap should set deepLocate',
        ).toBe(true);
        expect(
          edgeTask?.log?.dump?.deepLocate,
          'Edge tap should NOT set deepLocate',
        ).toBeFalsy();
      },
      360 * 1000,
    );
  },
);
