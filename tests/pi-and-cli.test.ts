import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, test } from 'vite-plus/test';

import { runCli } from '../packages/cli/src/index.ts';
import workflowExtension, {
  compactToolResult,
  computeEffectiveContextLimit,
  decideCacheWarmingAction,
  extensionPath,
} from '../packages/pi/src/index.ts';
import {
  createTask,
  installGlobalExtension,
  listProjectTasks,
  loadTask,
  runDoctor,
  saveProjectProfile,
  uninstallGlobalExtension,
  updateTaskInTransaction,
} from '../packages/workflow/src/index.ts';
import { checkDocs } from './check-docs.ts';
import {
  bootstrapTask,
  createSessionFile,
  createTempRepo,
  createTestProfile,
} from './test-helpers.ts';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

describe('Pi 扩展注册、CLI 子命令、全局安装与文档检查', () => {
  test('Pi 扩展注册精简后的命令与工具集合（不含已删除的 import/comment/tools）', () => {
    const commands = new Set<string>();
    const tools = new Map<
      string,
      {
        name: string;
        parameters?: {
          properties?: Record<string, Record<string, unknown>>;
          required?: string[];
        };
      }
    >();
    const events = new Set<string>();
    const flags = new Set<string>();

    const fakePi = {
      registerCommand: (name: string) => commands.add(name),
      registerTool: (def: {
        name: string;
        parameters?: {
          properties?: Record<string, Record<string, unknown>>;
          required?: string[];
        };
      }) => tools.set(def.name, def),
      registerFlag: (name: string) => flags.add(name),
      on: (name: string) => events.add(name),
      getActiveTools: () => ['read', 'bash'],
      setActiveTools: () => undefined,
      getCommands: () => [],
      getThinkingLevel: () => 'medium',
      appendEntry: () => undefined,
      sendUserMessage: () => undefined,
      sendMessage: () => undefined,
    };

    workflowExtension(fakePi as unknown as Parameters<typeof workflowExtension>[0]);

    assert.ok(flags.has('workflow-config'));
    assert.ok(commands.has('workflow'));
    assert.ok(commands.has('workflow:setup'));
    assert.ok(commands.has('workflow:approve'));
    assert.ok(commands.has('workflow:handoff'));
    assert.ok(commands.has('workflow:doctor'));
    assert.equal(commands.has('workflow:tools'), false);

    assert.ok(tools.has('workflow_dispatch'));
    assert.ok(tools.has('workflow_rework'));
    assert.equal(tools.get('workflow_rework')?.parameters?.properties?.reason?.maxLength, 2000);
    assert.ok(tools.has('workflow_resume'));
    assert.equal(tools.get('workflow_resume')?.parameters?.properties?.reason?.maxLength, 2000);
    assert.ok(tools.has('workflow_checkpoint'));
    assert.ok(tools.get('workflow_checkpoint')?.parameters?.properties?.summary);
    assert.ok(tools.has('workflow_check'));
    assert.ok(tools.has('workflow_finish'));
    assert.equal(
      tools.get('workflow_finish')?.parameters?.properties?.implementationPaths,
      undefined,
    );
    assert.equal(tools.get('workflow_finish')?.parameters?.properties?.incidentalPaths, undefined);
    assert.equal(tools.has('workflow_import'), false);
    assert.equal(tools.has('workflow_comment_plan'), false);
    assert.equal(tools.has('workflow_comment_apply'), false);
    assert.ok(events.has('tool_call'));
    assert.ok(events.has('tool_result'));
  });

  test('超长工具输出会被外置落盘并生成带失败行摘录的摘要', () => {
    const fixture = createTempRepo();
    try {
      const { task } = bootstrapTask(fixture, {
        profile: { policy: { toolChars: 1200 } },
      });
      const bigText = ['line 1 ok', 'FAIL: expected 1 to equal 2', 'x'.repeat(2000)].join('\n');
      const compacted = compactToolResult(
        { toolCallId: 'call-1', isError: true, content: [{ type: 'text', text: bigText }] },
        task.taskDir,
      );
      assert.ok(compacted);
      assert.equal(compacted.isError, true);
      const evidencePath = compacted.details?.evidence as string;
      assert.ok(existsSync(evidencePath));
      assert.equal(readFileSync(evidencePath, 'utf8'), bigText);
      assert.match(compacted.content[0].text, /FAIL: expected 1 to equal 2/);

      // 嵌套调用（parentToolCallId 非空）跳过截断
      assert.equal(
        compactToolResult(
          {
            toolCallId: 'nested-1',
            parentToolCallId: 'parent-1',
            toolName: 'read',
            isError: false,
            content: [{ type: 'text', text: 'x'.repeat(2000) }],
          },
          task.taskDir,
        ),
        undefined,
      );

      // 非错误源码读取不提取「失败相关行」
      const sourceText =
        Array.from({ length: 40 }, (_, idx) =>
          idx === 5
            ? 'export function isErrorObject(err: unknown) { return false; }'
            : `line ${idx} ok`,
        ).join('\n') +
        '\n' +
        'x'.repeat(1500);
      const nonErrorRead = compactToolResult(
        {
          toolCallId: 'read-1',
          toolName: 'read',
          isError: false,
          content: [{ type: 'text', text: sourceText }],
        },
        task.taskDir,
      );
      assert.ok(nonErrorRead);
      assert.doesNotMatch(nonErrorRead.content[0].text, /失败相关行/);
      assert.match(nonErrorRead.content[0].text, /可用 read\(/);

      // 非命令类 workflow_* 结构化结果放宽至 2x budget
      assert.equal(
        compactToolResult(
          {
            toolCallId: 'diff-1',
            toolName: 'workflow_diff',
            isError: false,
            content: [{ type: 'text', text: 'd'.repeat(1800) }],
          },
          task.taskDir,
        ),
        undefined,
      );
      assert.ok(
        compactToolResult(
          {
            toolCallId: 'diff-2',
            toolName: 'workflow_diff',
            isError: false,
            content: [{ type: 'text', text: 'd'.repeat(2600) }],
          },
          task.taskDir,
        ),
      );

      // 少行超长文本显示字符区间而非误导性行号
      const singleLineCompact = compactToolResult(
        {
          toolCallId: 'json-1',
          toolName: 'codemode',
          isError: false,
          content: [{ type: 'text', text: 'j'.repeat(2000) }],
        },
        task.taskDir,
      );
      assert.ok(singleLineCompact);
      assert.match(singleLineCompact.content[0].text, /前 \d+ 字符/);
    } finally {
      fixture.cleanup();
    }
  });

  test('cache_warming_decision 按角色与运行态区分，上下文预算兼顾角色与窗口比例，软提醒只在首次跨档触发', async () => {
    const fixture = createTempRepo();
    try {
      const { task, mainSessionFile } = bootstrapTask(fixture);

      // 窗口与角色双重护栏
      assert.equal(computeEffectiveContextLimit('main', 160_000, 1_000_000), 160_000);
      assert.equal(computeEffectiveContextLimit('main', 160_000, 128_000), 96_000);
      assert.equal(computeEffectiveContextLimit('implementer', 160_000, 1_000_000), 320_000);
      assert.equal(computeEffectiveContextLimit('reviewer', 160_000, 200_000), 150_000);

      // Main 活跃期放行保活，运行中子任务/待确认派发/终态停止保活
      assert.equal(decideCacheWarmingAction(task, 'main', null), undefined);
      const runningRun = {
        role: 'implementer' as const,
        runId: 'r1',
        generation: 1,
        phase: 'implement',
        reason: '实施',
        thinking: 'medium',
        sessionId: 's1',
        sessionFile: '/tmp/s1.jsonl',
        offsetBytes: 0,
        prefixHash: 'abc',
        reportPath: '/tmp/r1.md',
        initialTree: task.base,
        status: 'running' as const,
        startedAt: new Date().toISOString(),
      };
      const withRunningChild = {
        ...task,
        runs: [runningRun],
      };
      assert.deepEqual(decideCacheWarmingAction(withRunningChild, 'main', null), {
        action: 'stop',
      });
      assert.deepEqual(decideCacheWarmingAction({ ...task, status: 'cancelled' }, 'main', null), {
        action: 'stop',
      });
      assert.equal(
        decideCacheWarmingAction(withRunningChild, 'implementer', withRunningChild.runs[0]),
        undefined,
      );
      assert.deepEqual(
        decideCacheWarmingAction(task, 'implementer', {
          ...runningRun,
          status: 'done',
        }),
        { action: 'stop' },
      );

      // 通过扩展钩子验证软预算提醒（20 次探索 & 80%/100% 上下文）与 session_compact 重置
      const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
      const fakePi = {
        registerCommand: () => undefined,
        registerTool: () => undefined,
        registerFlag: () => undefined,
        on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => {
          const list = handlers.get(name) ?? [];
          list.push(fn);
          handlers.set(name, list);
        },
        getActiveTools: () => ['read', 'bash', 'codemode'],
        setActiveTools: () => undefined,
        getCommands: () => [],
        getThinkingLevel: () => 'medium',
        appendEntry: () => undefined,
        sendUserMessage: () => undefined,
        sendMessage: () => undefined,
      };
      workflowExtension(fakePi as unknown as Parameters<typeof workflowExtension>[0]);

      let mockTokens = 10_000;
      const fakeCtx = {
        cwd: fixture.repo,
        hasUI: false,
        isIdle: () => true,
        getContextUsage: () => ({ tokens: mockTokens, contextWindow: 1_000_000, percent: null }),
        sessionManager: {
          getSessionId: () => 'main-sess-1',
          getSessionFile: () => mainSessionFile,
          getBranch: () => [
            {
              type: 'custom',
              customType: 'workflow-binding',
              data: { taskDir: task.taskDir, role: 'main', notify: false },
            },
          ],
          getEntries: () => [],
          appendCustomEntry: () => undefined,
        },
        ui: { notify: () => undefined },
      };

      for (const fn of handlers.get('session_start') ?? []) {
        await fn({}, fakeCtx);
      }
      // 模拟 cache_warming_decision
      const cacheFn = handlers.get('cache_warming_decision')?.[0];
      assert.equal(cacheFn?.({}, fakeCtx), undefined);
      updateTaskInTransaction(task.taskDir, (draft) => {
        draft.entry.operation = {
          id: 'op1',
          role: 'implementer',
          kind: 'dispatch',
          status: 'preparing',
          phase: 'reserve',
          createdPane: false,
        };
      });
      assert.deepEqual(cacheFn?.({}, fakeCtx), { action: 'stop' });
      updateTaskInTransaction(task.taskDir, (draft) => {
        draft.entry.operation = null;
      });

      const toolResultFn = handlers.get('tool_result')![0];
      // 嵌套调用不计数
      assert.equal(
        toolResultFn(
          {
            toolCallId: 'n1',
            parentToolCallId: 'p1',
            toolName: 'read',
            content: [{ type: 'text', text: 'ok' }],
          },
          fakeCtx,
        ),
        undefined,
      );
      // 前 19 次顶层非工作流调用不提醒，第 20 次触发探索提醒
      for (let idx = 1; idx <= 19; idx++) {
        assert.equal(
          toolResultFn(
            { toolCallId: `t-${idx}`, toolName: 'read', content: [{ type: 'text', text: 'ok' }] },
            fakeCtx,
          ),
          undefined,
        );
      }
      const at20 = toolResultFn(
        { toolCallId: 't-20', toolName: 'codemode', content: [{ type: 'text', text: 'ok' }] },
        fakeCtx,
      ) as { content: { type: string; text: string }[] };
      assert.match(at20.content.map((c) => c.text).join('\n'), /已调用 20 次非工作流工具/);

      // 上下文到达 80%（128,000）触发一次，再刷一次不再重复；压缩后重置可再次触发
      mockTokens = 130_000;
      const at80 = toolResultFn(
        { toolCallId: 't-21', toolName: 'read', content: [{ type: 'text', text: 'ok' }] },
        fakeCtx,
      ) as { content: { type: string; text: string }[] };
      assert.match(at80.content.map((c) => c.text).join('\n'), /80%/);
      assert.equal(
        toolResultFn(
          { toolCallId: 't-22', toolName: 'read', content: [{ type: 'text', text: 'ok' }] },
          fakeCtx,
        ),
        undefined,
      );

      for (const fn of handlers.get('session_compact') ?? []) {
        fn({}, fakeCtx);
      }
      const afterCompact = toolResultFn(
        { toolCallId: 't-23', toolName: 'read', content: [{ type: 'text', text: 'ok' }] },
        fakeCtx,
      ) as { content: { type: string; text: string }[] };
      assert.match(afterCompact.content.map((c) => c.text).join('\n'), /80%/);
    } finally {
      fixture.cleanup();
    }
  });

  test('全局安装与卸载保留原有配置并生成备份文件', () => {
    const fixture = createTempRepo();
    try {
      const agentDir = resolve(fixture.root, 'pi-agent');
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(
        resolve(agentDir, 'settings.json'),
        JSON.stringify({ theme: 'dark', extensions: ['/other/ext.ts'] }, null, 2),
      );

      const installed = installGlobalExtension({ agentDir, extensionPath });
      assert.equal(installed.changed, true);
      assert.equal(installed.extensionsCount, 2);
      assert.ok(installed.backupFile && existsSync(installed.backupFile));

      const again = installGlobalExtension({ agentDir, extensionPath });
      assert.equal(again.changed, false);

      const removed = uninstallGlobalExtension({ agentDir, extensionPath });
      assert.equal(removed.changed, true);
      assert.equal(removed.extensionsCount, 1);
    } finally {
      fixture.cleanup();
    }
  });

  test('统一 CLI 子命令（gate / doctor / install-global）可正常执行', async () => {
    const fixture = createTempRepo();
    try {
      const { task } = bootstrapTask(fixture);
      assert.equal(await runCli(['gate', 'tree', task.taskDir]), 0);
      assert.equal(await runCli(['gate', 'status', task.taskDir]), 0);

      const report = await runDoctor({
        cwd: fixture.repo,
        taskDir: task.taskDir,
        agentDir: resolve(fixture.root, 'empty-agent'),
        extensionPath,
      });
      assert.equal(report.readOnly, true);
      assert.ok(report.checks.some((item) => item.name === '当前任务' && item.status === 'ok'));

      const agentDir = resolve(fixture.root, 'cli-agent');
      assert.equal(
        await runCli(['install-global', '--agent-dir', agentDir, '--extension', extensionPath]),
        0,
      );
      assert.equal(loadTask(task.taskDir).id, task.id);
    } finally {
      fixture.cleanup();
    }
  });

  test('/workflow 支持多行与超长目标文案：菜单使用多行编辑器、确认框不撑爆 TUI、任务完整保存目标', async () => {
    const fixture = createTempRepo();
    const previousHerdrEnv = process.env.HERDR_ENV;
    process.env.HERDR_ENV = '1';
    try {
      const profile = createTestProfile();
      saveProjectProfile(fixture.repo, profile, null);
      const mainSessionFile = createSessionFile(fixture.sessionsDir, 'main-long-goal');

      const longGoal = Array.from(
        { length: 45 },
        (_, index) =>
          `需求第 ${index + 1} 条：${'请保持模块职责清晰并补充完整验证步骤。'.repeat(5)}`,
      ).join('\n');
      assert.ok(longGoal.length > 4000);

      const registeredCommands = new Map<
        string,
        { handler: (args: string, ctx: unknown) => Promise<void> }
      >();
      const fakePi = {
        registerCommand: (
          name: string,
          def: { handler: (args: string, ctx: unknown) => Promise<void> },
        ) => registeredCommands.set(name, def),
        registerTool: () => undefined,
        registerFlag: () => undefined,
        on: () => undefined,
        getActiveTools: () => ['read', 'bash'],
        setActiveTools: () => undefined,
        getCommands: () => [],
        getThinkingLevel: () => 'medium',
        appendEntry: () => undefined,
        sendUserMessage: () => undefined,
        sendMessage: () => undefined,
      };
      workflowExtension(fakePi as unknown as Parameters<typeof workflowExtension>[0]);

      const workflowCommand = registeredCommands.get('workflow');
      assert.ok(workflowCommand);

      let editorCalls = 0;
      let inputCalls = 0;
      const confirmBodies: string[] = [];

      function createFakeContext(
        selectHandler: (title: string, options: string[]) => Promise<string | undefined>,
      ) {
        return {
          cwd: fixture.repo,
          hasUI: true,
          isIdle: () => true,
          hasPendingMessages: () => false,
          waitForIdle: async () => undefined,
          isProjectTrusted: () => true,
          sessionManager: {
            getSessionId: () => 'main-long-goal-session',
            getSessionFile: () => mainSessionFile,
            getBranch: () => [],
            getEntries: () => [],
            appendCustomEntry: () => undefined,
          },
          ui: {
            notify: () => undefined,
            select: async (title: string, options: string[]) => selectHandler(title, options),
            input: async () => {
              inputCalls += 1;
              return longGoal;
            },
            editor: async () => {
              editorCalls += 1;
              return longGoal;
            },
            confirm: async (_title: string, body: string) => {
              confirmBodies.push(body);
              return true;
            },
            setWidget: () => undefined,
            setStatus: () => undefined,
          },
        };
      }

      // 1. 通过 /workflow 菜单「开始新任务」输入超长多行目标
      await workflowCommand.handler(
        '',
        createFakeContext(async (_title, options) => {
          assert.ok(options.includes('开始新任务'));
          return '开始新任务';
        }),
      );

      assert.equal(editorCalls, 1);
      assert.equal(inputCalls, 0);
      assert.equal(confirmBodies.length, 1);
      assert.ok(
        confirmBodies[0].length < 1500,
        `确认弹窗内容过长（${confirmBodies[0].length} 字符），在 TUI 中会看不完整`,
      );
      assert.match(confirmBodies[0], /共 \d+ 字符/);

      const tasks = listProjectTasks(fixture.repo);
      assert.equal(tasks.length, 1);
      assert.equal(tasks[0].goal, longGoal);
      assert.ok(readFileSync(resolve(tasks[0].taskDir, 'plan.md'), 'utf8').includes(longGoal));

      // 2. 通过 /workflow <超长文案> 直接启动新任务，并验证超限报错为 goal_too_long 而非 goal_required
      const secondWorkflowCommands = new Map<
        string,
        { handler: (args: string, ctx: unknown) => Promise<void> }
      >();
      workflowExtension({
        ...fakePi,
        registerCommand: (
          name: string,
          def: { handler: (args: string, ctx: unknown) => Promise<void> },
        ) => secondWorkflowCommands.set(name, def),
      } as unknown as Parameters<typeof workflowExtension>[0]);
      const secondCommand = secondWorkflowCommands.get('workflow')!;

      const secondLongGoal = `${longGoal}\n补充验收：第 2 个长任务。`;
      await secondCommand.handler(
        secondLongGoal,
        createFakeContext(async () => undefined),
      );
      assert.equal(confirmBodies.length, 2);
      assert.ok(confirmBodies[1].length < 1500);
      assert.equal(listProjectTasks(fixture.repo).length, 2);

      // 3. 「接续已有任务」列表选项应保持单行且有长度上限，不撑爆选择器
      const thirdWorkflowCommands = new Map<
        string,
        { handler: (args: string, ctx: unknown) => Promise<void> }
      >();
      workflowExtension({
        ...fakePi,
        registerCommand: (
          name: string,
          def: { handler: (args: string, ctx: unknown) => Promise<void> },
        ) => thirdWorkflowCommands.set(name, def),
      } as unknown as Parameters<typeof workflowExtension>[0]);
      const thirdCommand = thirdWorkflowCommands.get('workflow')!;

      let selectStep = 0;
      await thirdCommand.handler(
        '',
        createFakeContext(async (_title, options) => {
          selectStep += 1;
          if (selectStep === 1) {
            return '接续已有任务';
          }
          for (const option of options) {
            assert.equal(option.includes('\n'), false);
            assert.ok(option.length <= 160);
          }
          return undefined;
        }),
      );
      assert.equal(selectStep, 2);

      // 4. 空目标仍报 goal_required；超出新上限时明确报 goal_too_long
      assert.throws(
        () =>
          createTask({
            repo: fixture.repo,
            goal: '   ',
            profile,
            evidence: { reference: 'test', quote: '' },
          }),
        /goal_required/,
      );
      assert.throws(
        () =>
          createTask({
            repo: fixture.repo,
            goal: '长'.repeat(50_001),
            profile,
            evidence: { reference: 'test', quote: '' },
          }),
        /goal_too_long/,
      );
    } finally {
      if (previousHerdrEnv === undefined) {
        delete process.env.HERDR_ENV;
      } else {
        process.env.HERDR_ENV = previousHerdrEnv;
      }
      fixture.cleanup();
    }
  });

  test('全部文档本地链接、锚点与小节引用检查通过', () => {
    assert.doesNotThrow(() => checkDocs(repoRoot));
  });
});
