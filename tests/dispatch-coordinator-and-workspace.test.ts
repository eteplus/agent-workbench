import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, test } from 'vite-plus/test';

import {
  approveCurrentVersion,
  attachSessionToTask,
  cleanupTaskPanes,
  finalizeDelivery,
  finishActiveRun,
  generateTaskDiff,
  getCurrentRunForRole,
  loadTask,
  nudgeRunningAgent,
  reconcilePendingDispatch,
  recordMainReview,
  resolveWorkspaceProvider,
  runDispatchFlow,
  type AgentPresenceStatus,
  type AgentRuntimeHandle,
  type AgentRuntimePort,
} from '../packages/workflow/src/index.ts';
import {
  appendSessionMessage,
  bootstrapTask,
  createSessionFile,
  createTempRepo,
  writeRunReportAndObservation,
} from './test-helpers.ts';

function createInMemoryFakeRuntime(
  taskDirectory: string,
  sessionsDirectory: string,
  options: {
    failOn?: 'allocate' | 'start' | 'send' | 'send_after_receipt';
    presenceAfterExit?: AgentPresenceStatus;
  } = {},
) {
  const liveAgents = new Map<string, AgentRuntimeHandle>();
  const closedPanes: string[] = [];
  const sentPrompts: { handle: AgentRuntimeHandle; promptText: string }[] = [];
  const receipts = new Set<string>();
  let paneSequence = 0;
  let sessionSequence = 0;

  const runtime: AgentRuntimePort = {
    async listLiveAgents() {
      return [...liveAgents.values()];
    },
    async allocateWorkspacePane() {
      if (options.failOn === 'allocate') {
        throw new Error('forced_allocate_failure');
      }
      paneSequence += 1;
      return `mem-pane-${paneSequence}`;
    },
    async startAgentSession(request) {
      if (options.failOn === 'start') {
        throw new Error('forced_start_failure');
      }
      sessionSequence += 1;
      const sessionId = `mem-session-${request.role}-${sessionSequence}`;
      const sessionFile = createSessionFile(sessionsDirectory, sessionId);
      attachSessionToTask({
        taskDir: taskDirectory,
        role: request.role,
        sessionId,
        sessionFile,
      });
      const handle: AgentRuntimeHandle = {
        agentName: request.agentName,
        paneId: request.paneId,
        sessionId,
        sessionFile,
      };
      liveAgents.set(request.paneId, handle);
      return handle;
    },
    async sendPrompt(handle, promptText) {
      sentPrompts.push({ handle, promptText });
      if (options.failOn === 'send') {
        throw new Error('forced_send_failure');
      }
      if (handle.sessionFile && existsSync(handle.sessionFile)) {
        appendSessionMessage(handle.sessionFile, 'user', promptText);
        appendSessionMessage(handle.sessionFile, 'assistant', '收到指令');
      }
      const match = /\[workflow-dispatch:([^\]]+)\]/.exec(promptText);
      if (match) {
        receipts.add(`[workflow-dispatch:${match[1]}]`);
      }
      if (options.failOn === 'send_after_receipt') {
        throw new Error('forced_timeout_after_receipt');
      }
    },
    async inspectAgentStatus(handle) {
      if (options.presenceAfterExit) {
        return options.presenceAfterExit;
      }
      if (handle.paneId && liveAgents.has(handle.paneId)) {
        return 'idle';
      }
      return 'exited';
    },
    async hasPromptReceipt(_handle, marker) {
      return receipts.has(marker);
    },
    async closePaneIfUnused(request) {
      closedPanes.push(request.paneId);
      liveAgents.delete(request.paneId);
      return 'closed';
    },
  };

  return {
    runtime,
    liveAgents,
    closedPanes,
    sentPrompts,
    receipts,
  };
}

describe('Phase 2 端口抽象、并行只读角色、轻量证据与快速差异', () => {
  test('纯内存 AgentRuntimePort 驱动 runDispatchFlow、失败关闭空窗与断线对账', async () => {
    const fixture = createTempRepo();
    try {
      const { task, mainSessionId, mainSessionFile } = bootstrapTask(fixture);

      // 1. 发指令前（start_agent）失败，自动关闭空窗口并标记 aborted_no_prompt_sent
      const failingStart = createInMemoryFakeRuntime(task.taskDir, fixture.sessionsDir, {
        failOn: 'start',
      });
      await assert.rejects(
        () =>
          runDispatchFlow(
            {
              taskDir: task.taskDir,
              mainSessionId,
              mainSessionFile,
              extensionPath: '/fake/ext.ts',
              runtime: failingStart.runtime,
            },
            { role: 'implementer' },
          ),
        /forced_start_failure/,
      );
      assert.equal(failingStart.closedPanes.length, 1);
      assert.equal(loadTask(task.taskDir).entry.operation?.status, 'aborted_no_prompt_sent');

      // 2. 发指令阶段超时但已产生回执，reconcilePendingDispatch 通过端口确认为 sent
      const afterReceipt = createInMemoryFakeRuntime(task.taskDir, fixture.sessionsDir, {
        failOn: 'send_after_receipt',
      });
      await assert.rejects(
        () =>
          runDispatchFlow(
            {
              taskDir: task.taskDir,
              mainSessionId,
              mainSessionFile,
              extensionPath: '/fake/ext.ts',
              runtime: afterReceipt.runtime,
            },
            { role: 'implementer' },
          ),
        /forced_timeout_after_receipt/,
      );
      assert.equal(loadTask(task.taskDir).entry.operation?.status, 'uncertain');
      const reconciled = await reconcilePendingDispatch({
        taskDir: task.taskDir,
        mainSessionId,
        mainSessionFile,
        extensionPath: '/fake/ext.ts',
        runtime: afterReceipt.runtime,
      });
      assert.equal(reconciled.resolved, true);
      if (reconciled.resolved) {
        assert.equal(reconciled.outcome, 'confirmed_sent');
      }
      assert.equal(loadTask(task.taskDir).entry.operation?.status, 'sent');
    } finally {
      fixture.cleanup();
    }
  });

  test('只读角色（researcher/tester）支持与 implementer 及同类并行派发、独立完成与多窗口回收', async () => {
    const fixture = createTempRepo();
    try {
      const { task, mainSessionId, mainSessionFile } = bootstrapTask(fixture, {
        profile: {
          flowTemplate: 'research-code-review',
          agents: {
            implementer: {
              provider: 'anthropic',
              model: 'claude-sonnet',
              thinking: 'medium',
              family: 'claude',
            },
            reviewer: {
              provider: 'openai',
              model: 'gpt-5',
              thinking: 'high',
              family: 'openai',
            },
            researcher: {
              provider: 'anthropic',
              model: 'claude-sonnet',
              thinking: 'low',
              family: 'claude',
            },
            tester: {
              provider: 'anthropic',
              model: 'claude-sonnet',
              thinking: 'low',
              family: 'claude',
            },
          },
        },
      });
      const fake = createInMemoryFakeRuntime(task.taskDir, fixture.sessionsDir);
      const context = {
        taskDir: task.taskDir,
        mainSessionId,
        mainSessionFile,
        extensionPath: '/fake/ext.ts',
        runtime: fake.runtime,
      };

      // 先派发 implementer
      const implDispatch = await runDispatchFlow(context, { role: 'implementer' });

      // implementer 运行期间，禁止再派第二个 implementer 或 reviewer
      await assert.rejects(
        () => runDispatchFlow(context, { role: 'implementer' }),
        /writer_still_active|finish_existing_run_before_dispatch/,
      );
      await assert.rejects(
        () => runDispatchFlow(context, { role: 'reviewer' }),
        /writer_still_active|finish_existing_run_before_dispatch/,
      );

      // implementer 运行期间，允许并行派发 researcher-1、researcher-2 和 tester
      const res1 = await runDispatchFlow(context, { role: 'researcher' });
      const res2 = await runDispatchFlow(context, { role: 'researcher' });
      const tester1 = await runDispatchFlow(context, { role: 'tester' });

      assert.notEqual(res1.runId, res2.runId);
      assert.notEqual(tester1.runId, res1.runId);
      assert.notEqual(res1.reportPath, res2.reportPath);

      const running = loadTask(task.taskDir).runs.filter((item) => item.status === 'running');
      assert.equal(running.length, 4);
      assert.equal(fake.liveAgents.size, 4);
      assert.equal(resolveWorkspaceProvider(loadTask(task.taskDir)).mode, 'shared');

      // 并行只读角色可通过 runId 精确 nudge 指定实例
      const nudgeRes = await nudgeRunningAgent(context, 'researcher', '请同步进度', res1.runId);
      assert.equal(nudgeRes.runId, res1.runId);
      assert.equal(nudgeRes.count, 1);

      // 让两个并行 researcher 以任意顺序分别完成，且不覆盖 implementer 的写租约与 active 阶段
      for (const run of running.filter((item) => item.role !== 'implementer')) {
        writeFileSync(run.reportPath, `# ${run.role}\nRun ID: ${run.runId}\n结论：完成\n`);
        finishActiveRun({
          taskDir: task.taskDir,
          role: run.role,
          sessionId: run.sessionId,
          sessionFile: run.sessionFile,
          status: 'done',
          verdict: 'na',
          reason: `${run.role} 完成`,
        });
      }
      assert.equal(loadTask(task.taskDir).writer?.runId, implDispatch.runId);
      assert.equal(loadTask(task.taskDir).stage, 'active');

      // 最后完成 implementer（自动记录允许范围内的净改动快照）
      writeFileSync(resolve(fixture.repo, 'src.ts'), 'export const value = 77;\n');
      writeRunReportAndObservation({
        taskDir: task.taskDir,
        role: 'implementer',
        responseModel: 'claude-sonnet-4-5',
        family: 'claude',
      });
      const implRun = getCurrentRunForRole(loadTask(task.taskDir), 'implementer')!;
      finishActiveRun({
        taskDir: task.taskDir,
        role: 'implementer',
        sessionId: implRun.sessionId,
        sessionFile: implRun.sessionFile,
        status: 'done',
        verdict: 'na',
        reason: '自动归类范围改动',
      });

      const finishedImpl = getCurrentRunForRole(loadTask(task.taskDir), 'implementer')!;
      assert.deepEqual(Object.keys(finishedImpl.implementationEvidence?.changedPaths ?? {}), [
        'src.ts',
      ]);

      generateTaskDiff(task.taskDir, { role: 'main', sessionId: mainSessionId });
      recordMainReview({
        taskDir: task.taskDir,
        mainSessionId,
        verdict: 'pass',
        reason: '通过',
      });
      await approveCurrentVersion({
        taskDir: task.taskDir,
        mainSessionId,
        dialog: { hasUI: true, ui: { confirm: async () => true } },
      });

      const delivered = await finalizeDelivery(context);
      assert.equal(delivered.status, 'delivered');
      assert.equal(fake.closedPanes.length, 4);
      const cleanup = await cleanupTaskPanes(context);
      assert.equal(cleanup.complete, true);
    } finally {
      fixture.cleanup();
    }
  });

  test('SharedWorkspaceProvider 快路径（无预存脏改动）与范围外草稿隔离', () => {
    const fixture = createTempRepo({
      'in-scope.ts': 'export const a = 1;\n',
      'out-scope.ts': 'export const b = 1;\n',
    });
    try {
      const { task, mainSessionId } = bootstrapTask(fixture, {
        profile: { allowedPaths: ['in-scope.ts', 'new-in-scope.ts'] },
      });

      writeFileSync(resolve(fixture.repo, 'in-scope.ts'), 'export const a = 2;\n');
      writeFileSync(resolve(fixture.repo, 'new-in-scope.ts'), 'export const n = 10;\n');
      // 修改范围外文件不影响 generateTaskDiff 正常运行
      writeFileSync(resolve(fixture.repo, 'out-scope.ts'), 'export const b = 999;\n');

      const diff = generateTaskDiff(task.taskDir, { role: 'main', sessionId: mainSessionId });
      assert.deepEqual(
        diff.paths.map((item) => item.path),
        ['in-scope.ts', 'new-in-scope.ts'],
      );
      const patchText = readFileSync(diff.patch, 'utf8');
      assert.match(patchText, /\+export const a = 2;/);
      assert.match(patchText, /\+export const n = 10;/);
      assert.doesNotMatch(patchText, /out-scope\.ts/);
    } finally {
      fixture.cleanup();
    }
  });
});
