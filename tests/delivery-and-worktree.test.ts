import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, test } from 'vite-plus/test';

import { runCli } from '../packages/cli/src/index.ts';
import {
  approveCurrentVersion,
  attachSessionToTask,
  checkToolAccess,
  createTask,
  deriveWorkflowState,
  finalizeDelivery,
  finishActiveRun,
  generateTaskDiff,
  getCurrentRunForRole,
  getTaskWorkingRoot,
  loadTask,
  recordMainReview,
  renderTaskStatusReport,
  runDispatchFlow,
  runDoctor,
  runTaskCheck,
  type AgentPresenceStatus,
  type AgentRuntimeHandle,
  type AgentRuntimePort,
} from '../packages/workflow/src/index.ts';
import {
  appendSessionMessage,
  bootstrapTask,
  createSessionFile,
  createTempRepo,
  createTestProfile,
  writeRunReportAndObservation,
} from './test-helpers.ts';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function createFakeRuntime(taskDirectory: string, sessionsDirectory: string): AgentRuntimePort {
  const liveAgents = new Map<string, AgentRuntimeHandle>();
  const receipts = new Set<string>();
  let seq = 0;

  return {
    async listLiveAgents() {
      return [...liveAgents.values()];
    },
    async allocateWorkspacePane() {
      seq += 1;
      return `wt-pane-${seq}`;
    },
    async startAgentSession(request) {
      seq += 1;
      const sessionId = `wt-sess-${request.role}-${seq}`;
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
      if (handle.sessionFile && existsSync(handle.sessionFile)) {
        appendSessionMessage(handle.sessionFile, 'user', promptText);
        appendSessionMessage(handle.sessionFile, 'assistant', '收到', {
          model: 'claude-sonnet',
          responseModel: 'claude-sonnet-4-5',
          usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 20, cost: { total: 0.01 } },
        });
      }
      const match = /\[workflow-dispatch:([^\]]+)\]/.exec(promptText);
      if (match) {
        receipts.add(`[workflow-dispatch:${match[1]}]`);
      }
    },
    async inspectAgentStatus(handle): Promise<AgentPresenceStatus> {
      return liveAgents.has(handle.paneId) ? 'idle' : 'exited';
    },
    async hasPromptReceipt(_handle, marker) {
      return receipts.has(marker);
    },
    async closePaneIfUnused(request) {
      liveAgents.delete(request.paneId);
      return 'closed';
    },
  };
}

async function completeImplementerEdit(params: {
  taskDir: string;
  mainSessionId: string;
  mainSessionFile: string;
  runtime: AgentRuntimePort;
  fileRelativePath: string;
  newContent: string;
}): Promise<void> {
  const initialTask = loadTask(params.taskDir);
  const workingRoot = getTaskWorkingRoot(initialTask);

  await runDispatchFlow(
    {
      taskDir: params.taskDir,
      mainSessionId: params.mainSessionId,
      mainSessionFile: params.mainSessionFile,
      mainPane: 'main-pane-1',
      extensionPath: '/tmp/ext.ts',
      runtime: params.runtime,
    },
    { role: 'implementer', reason: '修改目标文件' },
  );

  writeFileSync(resolve(workingRoot, params.fileRelativePath), params.newContent);
  writeRunReportAndObservation({
    taskDir: params.taskDir,
    role: 'implementer',
    responseModel: 'claude-sonnet-4-5',
    family: 'claude',
  });
  const implRun = getCurrentRunForRole(loadTask(params.taskDir), 'implementer')!;
  finishActiveRun({
    taskDir: params.taskDir,
    role: 'implementer',
    sessionId: implRun.sessionId,
    sessionFile: implRun.sessionFile,
    status: 'done',
    verdict: 'na',
    reason: '实施完成',
  });
}

describe('Phase 3：Git 交付策略与 Worktree 隔离', () => {
  test('默认 local_only 策略交付时不创建 git commit', async () => {
    const fixture = createTempRepo();
    try {
      const { task, mainSessionId, mainSessionFile } = bootstrapTask(fixture);
      const runtime = createFakeRuntime(task.taskDir, fixture.sessionsDir);

      await completeImplementerEdit({
        taskDir: task.taskDir,
        mainSessionId,
        mainSessionFile,
        runtime,
        fileRelativePath: 'src.ts',
        newContent: 'export const value = 2;\n',
      });

      generateTaskDiff(task.taskDir, { role: 'main', sessionId: mainSessionId });
      recordMainReview({ taskDir: task.taskDir, mainSessionId, verdict: 'pass', reason: '通过' });
      await approveCurrentVersion({
        taskDir: task.taskDir,
        mainSessionId,
        dialog: { hasUI: true, ui: { confirm: async () => true } },
      });

      const delivered = await finalizeDelivery({
        taskDir: task.taskDir,
        mainSessionId,
        mainSessionFile,
        mainPane: 'main-pane-1',
        runtime,
      });
      assert.equal(delivered.status, 'delivered');
      assert.equal(delivered.delivery?.status, 'skipped_local_only');
      assert.equal(git(fixture.repo, 'rev-parse', 'HEAD'), task.base);
      assert.equal(loadTask(task.taskDir).deliveryResult?.status, 'skipped_local_only');
    } finally {
      fixture.cleanup();
    }
  });

  test('git_commit 按验证基线门控，仅提交范围内净改动且保留范围外未跟踪文件', async () => {
    const fixture = createTempRepo({ 'unrelated.ts': 'export const other = 1;\n' });
    try {
      const { task, mainSessionId, mainSessionFile } = bootstrapTask(fixture, {
        profile: {
          allowedPaths: ['src.ts'],
          checks: {
            verify: { argv: ['node', '-e', 'process.exit(0)'] },
          },
          policy: {
            verificationBaseline: {
              reviewRequirement: 'main_or_independent',
              requiredChecks: ['verify'],
            },
            delivery: {
              action: 'git_commit',
              requireUserApproval: false,
              protectedBranches: ['main', 'master'],
              commitMessageTemplate: 'feat({taskId}): {goal} on {branch}',
            },
          },
        },
      });
      const runtime = createFakeRuntime(task.taskDir, fixture.sessionsDir);
      await completeImplementerEdit({
        taskDir: task.taskDir,
        mainSessionId,
        mainSessionFile,
        runtime,
        fileRelativePath: 'src.ts',
        newContent: 'export const value = 42;\n',
      });

      // 在范围外放置未跟踪草稿文件
      writeFileSync(resolve(fixture.repo, 'scratch.txt'), 'draft note\n');

      generateTaskDiff(task.taskDir, { role: 'main', sessionId: mainSessionId });
      recordMainReview({ taskDir: task.taskDir, mainSessionId, verdict: 'pass', reason: '通过' });

      // 验证基线要求 check 通过，未跑 check 前禁止交付和自动提交
      await assert.rejects(
        () =>
          finalizeDelivery({
            taskDir: task.taskDir,
            mainSessionId,
            mainSessionFile,
            mainPane: 'main-pane-1',
            runtime,
          }),
        /缺少固定检查记录：verify/,
      );
      assert.equal(git(fixture.repo, 'rev-parse', 'HEAD'), task.base);

      await runTaskCheck(task.taskDir, 'verify');

      const delivered = await finalizeDelivery({
        taskDir: task.taskDir,
        mainSessionId,
        mainSessionFile,
        mainPane: 'main-pane-1',
        runtime,
      });
      assert.equal(delivered.status, 'delivered');
      assert.equal(delivered.delivery?.status, 'committed');
      assert.deepEqual(delivered.delivery?.committedPaths, ['src.ts']);
      assert.ok(delivered.delivery?.commitHash && delivered.delivery.commitHash !== task.base);

      const headCommit = git(fixture.repo, 'rev-parse', 'HEAD');
      assert.equal(headCommit, delivered.delivery?.commitHash);
      const subject = git(fixture.repo, 'log', '-1', '--pretty=%s');
      assert.match(subject, new RegExp(`^feat\\(${task.id}\\): 完成核心模块改造 on `));
      const committedFiles = git(fixture.repo, 'show', '--name-only', '--pretty=');
      assert.equal(committedFiles, 'src.ts');
      assert.equal(readFileSync(resolve(fixture.repo, 'scratch.txt'), 'utf8'), 'draft note\n');
    } finally {
      fixture.cleanup();
    }
  });

  test('共享工作区存在无关暂存或基线脏重叠时拒绝自动 git_commit', async () => {
    const fixture = createTempRepo({ 'unrelated.ts': 'export const other = 1;\n' });
    try {
      const { task, mainSessionId, mainSessionFile } = bootstrapTask(fixture, {
        profile: {
          allowedPaths: ['src.ts'],
          policy: {
            delivery: {
              action: 'git_commit',
              requireUserApproval: false,
              protectedBranches: ['main', 'master'],
            },
          },
        },
      });
      const runtime = createFakeRuntime(task.taskDir, fixture.sessionsDir);
      await completeImplementerEdit({
        taskDir: task.taskDir,
        mainSessionId,
        mainSessionFile,
        runtime,
        fileRelativePath: 'src.ts',
        newContent: 'export const value = 3;\n',
      });
      generateTaskDiff(task.taskDir, { role: 'main', sessionId: mainSessionId });
      recordMainReview({ taskDir: task.taskDir, mainSessionId, verdict: 'pass', reason: '通过' });

      // 暂存范围外无关文件
      writeFileSync(resolve(fixture.repo, 'unrelated.ts'), 'export const other = 99;\n');
      git(fixture.repo, 'add', 'unrelated.ts');

      await assert.rejects(
        () =>
          finalizeDelivery({
            taskDir: task.taskDir,
            mainSessionId,
            mainSessionFile,
            mainPane: 'main-pane-1',
            runtime,
          }),
        /delivery_staged_conflict/,
      );
      assert.equal(git(fixture.repo, 'rev-parse', 'HEAD'), task.base);
    } finally {
      fixture.cleanup();
    }

    // 子场景 B：共享工作区下修改任务开始前已脏的文件
    const overlapFixture = createTempRepo();
    try {
      writeFileSync(resolve(overlapFixture.repo, 'src.ts'), 'export const value = 10;\n');
      const { task, mainSessionId, mainSessionFile } = bootstrapTask(overlapFixture, {
        profile: {
          allowedPaths: ['src.ts'],
          policy: {
            delivery: {
              action: 'git_commit',
              requireUserApproval: false,
              protectedBranches: ['main', 'master'],
            },
          },
        },
      });
      const runtime = createFakeRuntime(task.taskDir, overlapFixture.sessionsDir);
      await completeImplementerEdit({
        taskDir: task.taskDir,
        mainSessionId,
        mainSessionFile,
        runtime,
        fileRelativePath: 'src.ts',
        newContent: 'export const value = 20;\n',
      });
      generateTaskDiff(task.taskDir, { role: 'main', sessionId: mainSessionId });
      recordMainReview({ taskDir: task.taskDir, mainSessionId, verdict: 'pass', reason: '通过' });

      await assert.rejects(
        () =>
          finalizeDelivery({
            taskDir: task.taskDir,
            mainSessionId,
            mainSessionFile,
            mainPane: 'main-pane-1',
            runtime,
          }),
        /delivery_baseline_dirty_overlap/,
      );
      assert.equal(git(overlapFixture.repo, 'rev-parse', 'HEAD'), task.base);
    } finally {
      overlapFixture.cleanup();
    }
  });

  test('git_push 保护主分支并支持 committed_push_failed 无 reset 幂等重推', async () => {
    const fixture = createTempRepo();
    const bareRoot = mkdtempSync(join(tmpdir(), 'awb-bare-'));
    try {
      // 确保默认分支为 main 以测保护分支拦截
      git(fixture.repo, 'checkout', '-B', 'main');
      const protectedSetup = bootstrapTask(fixture, {
        profile: {
          allowedPaths: ['src.ts'],
          policy: {
            delivery: {
              action: 'git_push',
              requireUserApproval: false,
              protectedBranches: ['main', 'master'],
            },
          },
        },
      });
      const protectedRuntime = createFakeRuntime(protectedSetup.task.taskDir, fixture.sessionsDir);
      await completeImplementerEdit({
        taskDir: protectedSetup.task.taskDir,
        mainSessionId: protectedSetup.mainSessionId,
        mainSessionFile: protectedSetup.mainSessionFile,
        runtime: protectedRuntime,
        fileRelativePath: 'src.ts',
        newContent: 'export const value = 5;\n',
      });
      generateTaskDiff(protectedSetup.task.taskDir, {
        role: 'main',
        sessionId: protectedSetup.mainSessionId,
      });
      recordMainReview({
        taskDir: protectedSetup.task.taskDir,
        mainSessionId: protectedSetup.mainSessionId,
        verdict: 'pass',
        reason: '通过',
      });
      await assert.rejects(
        () =>
          finalizeDelivery({
            taskDir: protectedSetup.task.taskDir,
            mainSessionId: protectedSetup.mainSessionId,
            mainSessionFile: protectedSetup.mainSessionFile,
            mainPane: 'main-pane-1',
            runtime: protectedRuntime,
          }),
        /delivery_protected_branch/,
      );
      assert.equal(git(fixture.repo, 'rev-parse', 'HEAD'), protectedSetup.task.base);

      // 切到特性分支测 committed_push_failed 与恢复重推
      git(fixture.repo, 'checkout', '--', 'src.ts');
      git(fixture.repo, 'checkout', '-b', 'feature/phase3-push');
      git(fixture.repo, 'remote', 'add', 'origin', join(bareRoot, 'missing-remote.git'));

      const pushSetup = bootstrapTask(fixture, {
        profile: {
          allowedPaths: ['src.ts'],
          policy: {
            delivery: {
              action: 'git_push',
              requireUserApproval: false,
              protectedBranches: ['main', 'master'],
              remoteName: 'origin',
            },
          },
        },
      });
      const pushRuntime = createFakeRuntime(pushSetup.task.taskDir, fixture.sessionsDir);
      await completeImplementerEdit({
        taskDir: pushSetup.task.taskDir,
        mainSessionId: pushSetup.mainSessionId,
        mainSessionFile: pushSetup.mainSessionFile,
        runtime: pushRuntime,
        fileRelativePath: 'src.ts',
        newContent: 'export const value = 66;\n',
      });
      generateTaskDiff(pushSetup.task.taskDir, {
        role: 'main',
        sessionId: pushSetup.mainSessionId,
      });
      recordMainReview({
        taskDir: pushSetup.task.taskDir,
        mainSessionId: pushSetup.mainSessionId,
        verdict: 'pass',
        reason: '通过',
      });

      const failedPush = await finalizeDelivery({
        taskDir: pushSetup.task.taskDir,
        mainSessionId: pushSetup.mainSessionId,
        mainSessionFile: pushSetup.mainSessionFile,
        mainPane: 'main-pane-1',
        runtime: pushRuntime,
      });
      assert.equal(failedPush.status, 'push_failed');
      assert.equal(failedPush.delivery.status, 'committed_push_failed');
      assert.ok(failedPush.delivery.commitHash);
      // 保留本地 commit，不执行 git reset
      const preservedCommit = git(fixture.repo, 'rev-parse', 'HEAD');
      assert.equal(preservedCommit, failedPush.delivery.commitHash);
      assert.notEqual(loadTask(pushSetup.task.taskDir).stage, 'delivered');

      const pushFailedSnapshot = loadTask(pushSetup.task.taskDir);
      assert.equal(deriveWorkflowState(pushFailedSnapshot).phase, 'delivery_push_failed');
      const reportText = renderTaskStatusReport(pushFailedSnapshot);
      assert.match(reportText, /本地已提交（推送失败待重试）/);
      assert.match(reportText, /交付策略：git_push/);
      assert.match(reportText, /交付执行结果：committed_push_failed/);
      const pushDoctor = await runDoctor({
        cwd: fixture.repo,
        taskDir: pushSetup.task.taskDir,
        agentDir: resolve(fixture.root, 'empty-agent'),
      });
      assert.ok(
        pushDoctor.checks.some((item) => item.name === '交付推送' && item.status === 'warning'),
      );

      // 修复远端裸仓库并再次 finalizeDelivery 幂等重推
      const bareRepo = join(bareRoot, 'remote.git');
      execFileSync('git', ['init', '--bare', bareRepo], { stdio: 'ignore' });
      git(fixture.repo, 'remote', 'set-url', 'origin', bareRepo);

      const retried = await finalizeDelivery({
        taskDir: pushSetup.task.taskDir,
        mainSessionId: pushSetup.mainSessionId,
        mainSessionFile: pushSetup.mainSessionFile,
        mainPane: 'main-pane-1',
        runtime: pushRuntime,
      });
      assert.equal(retried.status, 'delivered');
      assert.equal(retried.delivery?.status, 'pushed');
      assert.equal(retried.delivery?.commitHash, preservedCommit);
      assert.equal(git(bareRepo, 'rev-parse', 'refs/heads/feature/phase3-push'), preservedCommit);

      // 回归：requireUserApproval=true 默认开关下，push 失败后重推不得被 commit 推进 HEAD 误触发 git_state_unconfirmed
      git(fixture.repo, 'remote', 'set-url', 'origin', join(bareRoot, 'broken-again.git'));
      const approvalPushSetup = bootstrapTask(fixture, {
        profile: {
          allowedPaths: ['src.ts'],
          policy: {
            delivery: {
              action: 'git_push',
              requireUserApproval: true,
              protectedBranches: ['main', 'master'],
              remoteName: 'origin',
            },
          },
        },
      });
      const approvalRuntime = createFakeRuntime(
        approvalPushSetup.task.taskDir,
        fixture.sessionsDir,
      );
      await completeImplementerEdit({
        taskDir: approvalPushSetup.task.taskDir,
        mainSessionId: approvalPushSetup.mainSessionId,
        mainSessionFile: approvalPushSetup.mainSessionFile,
        runtime: approvalRuntime,
        fileRelativePath: 'src.ts',
        newContent: 'export const value = 77;\n',
      });
      generateTaskDiff(approvalPushSetup.task.taskDir, {
        role: 'main',
        sessionId: approvalPushSetup.mainSessionId,
      });
      recordMainReview({
        taskDir: approvalPushSetup.task.taskDir,
        mainSessionId: approvalPushSetup.mainSessionId,
        verdict: 'pass',
        reason: '通过',
      });
      await approveCurrentVersion({
        taskDir: approvalPushSetup.task.taskDir,
        mainSessionId: approvalPushSetup.mainSessionId,
        dialog: { hasUI: true, ui: { confirm: async () => true } },
      });
      const failedWithApproval = await finalizeDelivery({
        taskDir: approvalPushSetup.task.taskDir,
        mainSessionId: approvalPushSetup.mainSessionId,
        mainSessionFile: approvalPushSetup.mainSessionFile,
        mainPane: 'main-pane-1',
        runtime: approvalRuntime,
      });
      assert.equal(failedWithApproval.status, 'push_failed');
      const approvedCommit = failedWithApproval.delivery.commitHash!;
      git(fixture.repo, 'remote', 'set-url', 'origin', bareRepo);
      const retriedWithApproval = await finalizeDelivery({
        taskDir: approvalPushSetup.task.taskDir,
        mainSessionId: approvalPushSetup.mainSessionId,
        mainSessionFile: approvalPushSetup.mainSessionFile,
        mainPane: 'main-pane-1',
        runtime: approvalRuntime,
      });
      assert.equal(retriedWithApproval.status, 'delivered');
      assert.equal(retriedWithApproval.delivery?.status, 'pushed');
      assert.equal(retriedWithApproval.delivery?.commitHash, approvedCommit);
      assert.equal(git(bareRepo, 'rev-parse', 'refs/heads/feature/phase3-push'), approvedCommit);
    } finally {
      rmSync(bareRoot, { recursive: true, force: true });
      fixture.cleanup();
    }
  });

  test('workspaceMode=worktree 端到端：隔离主仓库脏改动、自动清理干净 worktree、保留未提交脏 worktree', async () => {
    const fixture = createTempRepo();
    try {
      // 在主仓库提前放置未提交的本地草稿，验证 worktree 完全隔离
      writeFileSync(resolve(fixture.repo, 'src.ts'), 'export const value = 999;\n');

      // 场景 1：worktree + git_commit -> 交付提交后工作区变干净，自动清理 worktree 目录并保留分支提交
      const cleanProfile = createTestProfile({
        workspaceMode: 'worktree',
        allowedPaths: ['src.ts'],
        checks: { verify: { argv: ['node', '-e', 'process.exit(0)'] } },
        policy: {
          delivery: {
            action: 'git_commit',
            requireUserApproval: false,
            protectedBranches: ['main', 'master'],
          },
        },
      });
      const mainSessionId1 = 'wt-main-1';
      const mainSessionFile1 = createSessionFile(fixture.sessionsDir, mainSessionId1);
      const task1 = createTask({
        repo: fixture.repo,
        goal: '在独立 worktree 中完成修改并提交',
        profile: cleanProfile,
        evidence: { quote: '确认范围' },
      });
      attachSessionToTask({
        taskDir: task1.taskDir,
        role: 'main',
        sessionId: mainSessionId1,
        sessionFile: mainSessionFile1,
      });

      assert.equal(task1.workspaceMode, 'worktree');
      assert.ok(task1.worktreePath && existsSync(task1.worktreePath));
      assert.equal(task1.worktreeBranch, `workflow/${task1.id}`);
      assert.equal(getTaskWorkingRoot(task1), task1.worktreePath);
      const wtDoctor = await runDoctor({
        cwd: fixture.repo,
        taskDir: task1.taskDir,
        agentDir: resolve(fixture.root, 'empty-agent'),
      });
      assert.ok(
        wtDoctor.checks.some((item) => item.name === 'Worktree 状态' && item.status === 'ok'),
      );
      assert.match(renderTaskStatusReport(task1), /工作区模式：worktree/);
      // worktree 从 baseCommit 检出，不受主仓库未提交修改影响
      assert.equal(
        readFileSync(resolve(task1.worktreePath, 'src.ts'), 'utf8'),
        'export const value = 1;\n',
      );

      const runtime1 = createFakeRuntime(task1.taskDir, fixture.sessionsDir);
      await runDispatchFlow(
        {
          taskDir: task1.taskDir,
          mainSessionId: mainSessionId1,
          mainSessionFile: mainSessionFile1,
          mainPane: 'main-pane-1',
          extensionPath: '/tmp/ext.ts',
          runtime: runtime1,
        },
        { role: 'implementer', reason: '在 worktree 修改' },
      );
      const loadedTask1 = loadTask(task1.taskDir);
      const activeImpl1 = getCurrentRunForRole(loadedTask1, 'implementer')!;
      const allowedDecision = checkToolAccess({
        task: loadedTask1,
        role: 'implementer',
        sessionId: activeImpl1.sessionId,
        toolName: 'write',
        inputPath: 'src.ts',
        workingDirectory: task1.worktreePath,
      });
      assert.equal(allowedDecision.allowed, true);

      writeFileSync(resolve(task1.worktreePath, 'src.ts'), 'export const value = 88;\n');
      // 主仓库中的未提交修改保持原样未被覆盖
      assert.equal(
        readFileSync(resolve(fixture.repo, 'src.ts'), 'utf8'),
        'export const value = 999;\n',
      );

      writeRunReportAndObservation({
        taskDir: task1.taskDir,
        role: 'implementer',
        responseModel: 'claude-sonnet-4-5',
        family: 'claude',
      });
      finishActiveRun({
        taskDir: task1.taskDir,
        role: 'implementer',
        sessionId: activeImpl1.sessionId,
        sessionFile: activeImpl1.sessionFile,
        status: 'done',
        verdict: 'na',
        reason: '完成',
      });

      await runTaskCheck(task1.taskDir, 'verify');
      assert.equal(await runCli(['gate', 'tree', task1.taskDir]), 0);
      generateTaskDiff(task1.taskDir, { role: 'main', sessionId: mainSessionId1 });
      recordMainReview({
        taskDir: task1.taskDir,
        mainSessionId: mainSessionId1,
        verdict: 'pass',
        reason: '通过',
      });

      const delivered1 = await finalizeDelivery({
        taskDir: task1.taskDir,
        mainSessionId: mainSessionId1,
        mainSessionFile: mainSessionFile1,
        mainPane: 'main-pane-1',
        runtime: runtime1,
      });
      assert.equal(delivered1.status, 'delivered');
      assert.equal(delivered1.delivery?.status, 'committed');
      assert.equal(delivered1.worktreeCleanup?.removed, true);
      assert.equal(existsSync(task1.worktreePath), false);
      assert.equal(
        git(fixture.repo, 'rev-parse', `refs/heads/${task1.worktreeBranch}`),
        delivered1.delivery?.commitHash,
      );

      // 场景 2：worktree + local_only -> 存在未提交改动时保留 worktree 目录，防止丢代码
      const mainSessionId2 = 'wt-main-2';
      const mainSessionFile2 = createSessionFile(fixture.sessionsDir, mainSessionId2);
      const task2 = createTask({
        repo: fixture.repo,
        goal: '保留未提交 worktree 交付产物',
        profile: createTestProfile({ workspaceMode: 'worktree', allowedPaths: ['src.ts'] }),
        evidence: { quote: '确认范围' },
      });
      attachSessionToTask({
        taskDir: task2.taskDir,
        role: 'main',
        sessionId: mainSessionId2,
        sessionFile: mainSessionFile2,
      });
      const runtime2 = createFakeRuntime(task2.taskDir, fixture.sessionsDir);
      await completeImplementerEdit({
        taskDir: task2.taskDir,
        mainSessionId: mainSessionId2,
        mainSessionFile: mainSessionFile2,
        runtime: runtime2,
        fileRelativePath: 'src.ts',
        newContent: 'export const value = 777;\n',
      });
      generateTaskDiff(task2.taskDir, { role: 'main', sessionId: mainSessionId2 });
      recordMainReview({
        taskDir: task2.taskDir,
        mainSessionId: mainSessionId2,
        verdict: 'pass',
        reason: '通过',
      });
      await approveCurrentVersion({
        taskDir: task2.taskDir,
        mainSessionId: mainSessionId2,
        dialog: { hasUI: true, ui: { confirm: async () => true } },
      });

      const delivered2 = await finalizeDelivery({
        taskDir: task2.taskDir,
        mainSessionId: mainSessionId2,
        mainSessionFile: mainSessionFile2,
        mainPane: 'main-pane-1',
        runtime: runtime2,
      });
      assert.equal(delivered2.status, 'delivered');
      assert.equal(delivered2.worktreeCleanup?.removed, false);
      assert.equal(delivered2.worktreeCleanup?.preservedReason, 'dirty_uncommitted_changes');
      assert.ok(task2.worktreePath && existsSync(task2.worktreePath));
      assert.equal(
        readFileSync(resolve(task2.worktreePath, 'src.ts'), 'utf8'),
        'export const value = 777;\n',
      );
      assert.equal(
        readFileSync(resolve(fixture.repo, 'src.ts'), 'utf8'),
        'export const value = 999;\n',
      );
    } finally {
      fixture.cleanup();
    }
  });
});
