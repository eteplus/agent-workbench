import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, test } from 'vite-plus/test';

import {
  checkTaskGate,
  cleanupTaskPanes,
  computeTreeHash,
  deriveWorkflowState,
  dispatchRole,
  finishActiveRun,
  getCurrentRunForRole,
  loadTask,
  nudgeRunningAgent,
  reconcilePendingDispatch,
  recoverCrashedChecks,
  resolveActiveCheck,
  resolveUncertainDispatchByUser,
  runTaskCheck,
  stopTask,
  updateTaskInTransaction,
} from '../packages/workflow/src/index.ts';
import {
  bootstrapTask,
  createFakeHerdr,
  createTempRepo,
  writeRunReportAndObservation,
} from './test-helpers.ts';

describe('派发异常恢复与固定检查崩溃自愈', () => {
  test('发指令前阶段（如启动代理失败）自动关闭空窗口并退出，不卡死任务', async () => {
    const fixture = createTempRepo();
    try {
      const { task, mainSessionId, mainSessionFile } = bootstrapTask(fixture);
      const fake = createFakeHerdr(task.taskDir, fixture.sessionsDir, { failOn: 'agent start' });
      const context = {
        taskDir: task.taskDir,
        mainSessionId,
        mainSessionFile,
        managed: true,
        extensionPath: '/fake/ext.ts',
        command: fake.command,
        delay: async () => undefined,
      };

      await assert.rejects(() => dispatchRole(context, { role: 'implementer' }));

      const afterFail = loadTask(task.taskDir);
      assert.equal(afterFail.entry.operation?.status, 'aborted_no_prompt_sent');
      assert.equal(fake.state.closedPanes.length, 1);
      assert.equal(afterFail.entry.panes.implementer?.closed, true);

      fake.state.failOn = undefined;
      const retry = await dispatchRole(context, { role: 'implementer' });
      assert.equal(retry.status, 'dispatched');
    } finally {
      fixture.cleanup();
    }
  });

  test('workflow_resume 发送超时但日志已有回执时，对账自动确认为已发送', async () => {
    const fixture = createTempRepo();
    try {
      const { task, mainSessionId, mainSessionFile } = bootstrapTask(fixture);
      const fake = createFakeHerdr(task.taskDir, fixture.sessionsDir);
      const context = {
        taskDir: task.taskDir,
        mainSessionId,
        mainSessionFile,
        managed: true,
        extensionPath: '/fake/ext.ts',
        command: fake.command,
        delay: async () => undefined,
      };

      await dispatchRole(context, { role: 'implementer' });
      writeFileSync(resolve(fixture.repo, 'src.ts'), 'export const value = 2;\n');
      writeRunReportAndObservation({
        taskDir: task.taskDir,
        role: 'implementer',
        responseModel: 'claude-sonnet-4-5',
        family: 'claude',
      });
      const firstRun = getCurrentRunForRole(loadTask(task.taskDir), 'implementer')!;
      finishActiveRun({
        taskDir: task.taskDir,
        role: 'implementer',
        sessionId: firstRun.sessionId,
        sessionFile: firstRun.sessionFile,
        status: 'partial',
        verdict: 'na',
        reason: '做到一半需要继续',
      });

      fake.state.failOn = 'agent prompt after receipt';
      await assert.rejects(() =>
        dispatchRole(context, { role: 'implementer', resume: true, reason: '继续完成剩余部分' }),
      );
      assert.equal(loadTask(task.taskDir).entry.operation?.status, 'uncertain');

      fake.state.failOn = undefined;
      const reconciled = await reconcilePendingDispatch(context);
      assert.equal(reconciled.resolved, true);
      if (reconciled.resolved) {
        assert.equal(reconciled.outcome, 'confirmed_sent');
      }
      assert.equal(loadTask(task.taskDir).entry.operation?.status, 'sent');
    } finally {
      fixture.cleanup();
    }
  });

  test('发指令失败且子代理已退出无回执时，自动撤销空轮次、释放写权限并回退返修次数', async () => {
    const fixture = createTempRepo();
    try {
      const { task, mainSessionId, mainSessionFile } = bootstrapTask(fixture);
      const fake = createFakeHerdr(task.taskDir, fixture.sessionsDir, {
        autoWriteReceipt: false,
      });
      const context = {
        taskDir: task.taskDir,
        mainSessionId,
        mainSessionFile,
        managed: true,
        extensionPath: '/fake/ext.ts',
        command: fake.command,
        delay: async () => undefined,
      };

      fake.state.failOn = 'agent prompt';
      await assert.rejects(() => dispatchRole(context, { role: 'implementer' }));
      assert.equal(loadTask(task.taskDir).entry.operation?.status, 'uncertain');

      fake.state.failOn = undefined;
      fake.state.agents = [];
      const reconciled = await reconcilePendingDispatch(context);
      assert.equal(reconciled.resolved, true);
      if (reconciled.resolved) {
        assert.equal(reconciled.outcome, 'auto_compensated');
      }
      const after = loadTask(task.taskDir);
      assert.equal(after.writer, null);
      assert.equal(after.entry.operation?.status, 'aborted_no_prompt_sent');
      assert.equal(getCurrentRunForRole(after, 'implementer')?.status, 'cancelled');
    } finally {
      fixture.cleanup();
    }
  });

  test('子代理仍存活且无回执时，可经用户确认解除不确定派发状态；nudge 最多 2 次', async () => {
    const fixture = createTempRepo();
    try {
      const { task, mainSessionId, mainSessionFile } = bootstrapTask(fixture);
      const fake = createFakeHerdr(task.taskDir, fixture.sessionsDir, {
        autoWriteReceipt: false,
      });
      const context = {
        taskDir: task.taskDir,
        mainSessionId,
        mainSessionFile,
        managed: true,
        extensionPath: '/fake/ext.ts',
        command: fake.command,
        delay: async () => undefined,
      };

      fake.state.failOn = 'agent prompt';
      await assert.rejects(() => dispatchRole(context, { role: 'implementer' }));

      fake.state.failOn = undefined;
      const reconciled = await reconcilePendingDispatch(context);
      assert.equal(reconciled.resolved, false);

      resolveUncertainDispatchByUser({
        taskDir: task.taskDir,
        mainSessionId,
        markAs: 'sent',
      });
      assert.equal(loadTask(task.taskDir).entry.operation?.status, 'sent');

      assert.equal((await nudgeRunningAgent(context, 'implementer', '请提交结果')).count, 1);
      assert.equal((await nudgeRunningAgent(context, 'implementer', '再次提醒')).count, 2);
      await assert.rejects(
        () => nudgeRunningAgent(context, 'implementer', '第三次应被拦'),
        /nudge_limit_reached/,
      );
    } finally {
      fixture.cleanup();
    }
  });

  test('固定检查运行与宿主崩溃后自动探测进程退出并解锁', async () => {
    const fixture = createTempRepo();
    try {
      const { task } = bootstrapTask(fixture, {
        profile: {
          checks: {
            smoke: { argv: [process.execPath, '-e', 'console.log("ok")'] },
          },
        },
      });

      const runResult = await runTaskCheck(task.taskDir, 'smoke');
      assert.equal(runResult.status, 'passed');

      updateTaskInTransaction(task.taskDir, (draft) => {
        draft.checkAttempts.push({
          attemptId: 'crashed-attempt-1',
          checkName: 'smoke',
          ownerPid: 999_999,
          processGroupId: 999_998,
          status: 'running',
          exitCode: null,
          tree: computeTreeHash(draft.repo, draft.base),
          afterTree: null,
          logPath: resolve(draft.taskDir, 'evidence/checks/missing.log'),
          logDigest: null,
          termination: null,
          evidenceComplete: false,
          cleanupVerified: false,
          cleanupError: null,
          failureLines: [],
          isActive: true,
          startedAt: new Date().toISOString(),
          finishedAt: null,
          resolvedAt: null,
        });
      });

      assert.equal(deriveWorkflowState(loadTask(task.taskDir)).phase, 'check_running');

      const recovered = recoverCrashedChecks(task.taskDir);
      assert.equal(recovered.length, 1);
      assert.equal(recovered[0].status, 'crashed');
      assert.equal(recovered[0].termination, 'controller_crashed');
      assert.equal(recovered[0].isActive, false);

      const resolved = resolveActiveCheck(task.taskDir, 'crashed-attempt-1');
      assert.equal(resolved.isActive, false);
    } finally {
      fixture.cleanup();
    }
  });

  test('无运行轮次的孤儿新建窗口在 stopTask 时可被安全关闭', async () => {
    const fixture = createTempRepo();
    try {
      const { task, mainSessionId, mainSessionFile } = bootstrapTask(fixture);
      const fake = createFakeHerdr(task.taskDir, fixture.sessionsDir);
      const context = {
        taskDir: task.taskDir,
        mainSessionId,
        mainSessionFile,
        managed: true,
        extensionPath: '/fake/ext.ts',
        command: fake.command,
        delay: async () => undefined,
      };

      updateTaskInTransaction(task.taskDir, (draft) => {
        draft.entry.panes.implementer = {
          pane: 'pane-orphan-1',
          operationId: 'op-1',
          created: true,
          closed: false,
        };
      });

      await stopTask({ ...context, status: 'cancelled', reason: '终止并清理空窗' });
      assert.ok(fake.state.closedPanes.includes('pane-orphan-1'));
      const cleanup = await cleanupTaskPanes(context);
      assert.equal(cleanup.complete, true);
      assert.doesNotThrow(() => checkTaskGate(loadTask(task.taskDir), 'cleanup'));
    } finally {
      fixture.cleanup();
    }
  });

  test('H6 回归：单层进程组检查支持超过 200KB 的单行输出而不误杀，超时时清理进程组', async () => {
    const fixture = createTempRepo();
    try {
      const { task } = bootstrapTask(fixture, {
        profile: {
          checks: {
            verbose: {
              argv: [process.execPath, '-e', 'process.stdout.write("A".repeat(220000) + "\\n")'],
            },
            slow: {
              argv: [process.execPath, '-e', 'setTimeout(() => {}, 10000)'],
              timeoutMs: 150,
              graceMs: 50,
            },
          },
        },
      });

      const verboseResult = await runTaskCheck(task.taskDir, 'verbose');
      assert.equal(verboseResult.status, 'passed');
      if (verboseResult.status === 'passed') {
        assert.equal(verboseResult.attempt.termination, null);
        const logContent = readFileSync(verboseResult.attempt.logPath, 'utf8');
        assert.ok(logContent.includes('A'.repeat(220_000)));
        assert.ok(logContent.includes('check_exit=0'));
      }

      const slowResult = await runTaskCheck(task.taskDir, 'slow');
      assert.equal(slowResult.status, 'failed');
      if (slowResult.status === 'failed') {
        assert.equal(slowResult.attempt.termination, 'timeout');
        assert.equal(slowResult.attempt.cleanupVerified, true);
        assert.equal(slowResult.attempt.isActive, false);
      }
    } finally {
      fixture.cleanup();
    }
  });
});
