import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, test } from 'vite-plus/test';

import { promptForDecision } from '../packages/pi/src/index.ts';
import {
  applyTaskStageTransition,
  approveCurrentVersion,
  attachSessionToTask,
  beginMainHandoff,
  buildTaskPanel,
  cancelMainHandoff,
  checkTaskGate,
  checkToolAccess,
  cleanupTerminalArtifacts,
  computeTreeHash,
  DEFAULT_POLICY,
  deriveWorkflowState,
  dispatchRole,
  evaluateVerificationBaseline,
  expandTaskScope,
  finalizeDelivery,
  finishActiveRun,
  generateTaskDiff,
  getCurrentRunForRole,
  getNotifySignalPath,
  getSnapshotJsonPath,
  getStateDbPath,
  hashBytes,
  listPendingTaskEvents,
  listTaskMenuActions,
  loadTask,
  markTaskEventsDelivered,
  readInitialSnapshot,
  recordAgentNotice,
  recordMainReview,
  recordDecision,
  revalidateCurrentVersion,
  saveCheckpoint,
  saveProjectProfile,
  stopTask,
  transitionTaskStage,
  updateTaskInTransaction,
  validateBaseline,
  validateProjectProfile,
} from '../packages/workflow/src/index.ts';
import {
  bootstrapTask,
  createFakeHerdr,
  createSessionFile,
  createTempRepo,
  createTestProfile,
  writeRunReportAndObservation,
} from './test-helpers.ts';

describe('工作流核心流程与状态机', () => {
  test('SQLite 事务存储会同步刷出只读 task.json，且标准字节 SHA-256 与真实内容一致', () => {
    const fixture = createTempRepo({ 'a.txt': 'hello world\n' });
    try {
      writeFileSync(resolve(fixture.repo, 'a.txt'), 'hello dirty\n');
      const { task } = bootstrapTask(fixture);
      assert.ok(existsSync(getStateDbPath(task.taskDir)));
      assert.ok(existsSync(getSnapshotJsonPath(task.taskDir)));
      const exported = JSON.parse(readFileSync(getSnapshotJsonPath(task.taskDir), 'utf8')) as {
        id: string;
        revision: number;
      };
      assert.equal(exported.id, task.id);
      assert.equal(exported.revision, task.revision);

      const manifest = validateBaseline(task);
      const rawBytes = readFileSync(resolve(fixture.repo, 'a.txt'));
      assert.equal(manifest.paths['a.txt'].sha256, hashBytes(rawBytes));
      assert.notEqual(manifest.paths['a.txt'].sha256, hashBytes(JSON.stringify(rawBytes)));
      assert.equal(Object.hasOwn(manifest.paths, 'src.ts'), false);
    } finally {
      fixture.cleanup();
    }
  });

  test('跨目录调用不依赖当前工作目录，项目配置校验无需 schema 版本号', () => {
    const fixture = createTempRepo();
    const originalCwd = process.cwd();
    try {
      process.chdir('/tmp');
      const saved = saveProjectProfile(fixture.repo, createTestProfile());
      assert.equal(saved.agents.implementer.family, 'claude');
      assert.equal(saved.agents.reviewer.family, 'openai');
      const { task } = bootstrapTask(fixture);
      const loaded = loadTask(task.taskDir);
      assert.equal(loaded.id, task.id);
      assert.equal(computeTreeHash(loaded.repo, loaded.base).length, 40);
      assert.throws(() => validateProjectProfile({ agents: {} }), /implementer 和 reviewer/);
    } finally {
      process.chdir(originalCwd);
      fixture.cleanup();
    }
  });

  test('完整闭环：实施 -> 净改动差异 -> 主会话审查 -> 批准 -> 交付并清理，且 compact 后最终补丁仍可读', async () => {
    const fixture = createTempRepo({ 'existing.ts': 'export const oldVal = 1;\n' });
    try {
      writeFileSync(resolve(fixture.repo, 'existing.ts'), 'export const oldVal = 2;\n');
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

      assert.equal(deriveWorkflowState(loadTask(task.taskDir)).phase, 'ready_to_implement');

      const dispatched = await dispatchRole(context, { role: 'implementer' });
      assert.equal(dispatched.status, 'dispatched');
      assert.equal(deriveWorkflowState(loadTask(task.taskDir)).phase, 'running_child');

      writeFileSync(resolve(fixture.repo, 'src.ts'), 'export const value = 42;\n');
      writeFileSync(resolve(fixture.repo, 'incidental.log'), 'temp\n');
      writeRunReportAndObservation({
        taskDir: task.taskDir,
        role: 'implementer',
        responseModel: 'claude-sonnet-4-5',
        family: 'claude',
      });
      const implementerRun = getCurrentRunForRole(loadTask(task.taskDir), 'implementer')!;
      // 未配置 expectedResponseModel 也能自动记录 observedFamily
      const implementerSession = loadTask(task.taskDir).sessions.find(
        (item) => item.sessionId === implementerRun.sessionId,
      );
      assert.equal(implementerSession?.observedFamily, 'claude');

      finishActiveRun({
        taskDir: task.taskDir,
        role: 'implementer',
        sessionId: implementerRun.sessionId,
        sessionFile: implementerRun.sessionFile,
        status: 'done',
        verdict: 'na',
        reason: '完成改动',
      });

      const menu = listTaskMenuActions(task.taskDir);
      assert.equal(menu.derived.phase, 'ready_to_review');
      assert.ok(menu.actions.some((item) => item.id === 'request_main_continue'));

      const initialRead = readInitialSnapshot(task.taskDir, { path: 'existing.ts' });
      assert.equal(initialRead.exists, true);
      assert.match(initialRead.content ?? '', /oldVal = 2/);

      const diff = generateTaskDiff(task.taskDir, { role: 'main', sessionId: mainSessionId });
      assert.deepEqual(
        diff.paths.map((item) => item.path),
        ['incidental.log', 'src.ts'],
      );
      assert.equal(diff.changedCount, 2);

      recordMainReview({
        taskDir: task.taskDir,
        mainSessionId,
        verdict: 'pass',
        reason: '低风险改动，核对无误',
      });

      const firstFinalize = await finalizeDelivery(context);
      assert.equal(firstFinalize.status, 'awaiting_user');
      assert.equal(deriveWorkflowState(loadTask(task.taskDir)).phase, 'awaiting_code_approval');

      await approveCurrentVersion({
        taskDir: task.taskDir,
        mainSessionId,
        dialog: { hasUI: true, ui: { confirm: async () => true } },
      });

      const delivered = await finalizeDelivery(context);
      assert.equal(delivered.status, 'delivered');
      assert.equal(fake.state.closedPanes.length, 1);
      assert.equal(deriveWorkflowState(loadTask(task.taskDir)).phase, 'delivered');
      assert.equal(buildTaskPanel(task.taskDir).phaseCode, 'delivered');

      const cleanedTask = loadTask(task.taskDir);
      assert.ok(cleanedTask.artifactCleanup?.completedAt);
      assert.ok(existsSync(diff.patch));
      assert.doesNotThrow(() => validateBaseline(cleanedTask));
      assert.equal(cleanupTerminalArtifacts(task.taskDir).status, 'already_cleaned');
    } finally {
      fixture.cleanup();
    }
  });

  test('独立审查返修后复审，以及通过后代码变动再重验复审的完整闭环', async () => {
    const fixture = createTempRepo();
    try {
      const { task, mainSessionId, mainSessionFile } = bootstrapTask(fixture, {
        profile: { policy: { requireCrossFamilyReview: true, maxReworks: 2 } },
      });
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

      // 第 1 轮实施
      await dispatchRole(context, { role: 'implementer' });
      writeFileSync(resolve(fixture.repo, 'src.ts'), 'export const value = 10;\n');
      writeRunReportAndObservation({
        taskDir: task.taskDir,
        role: 'implementer',
        responseModel: 'claude-sonnet-4-5',
        family: 'claude',
      });
      let implementerRun = getCurrentRunForRole(loadTask(task.taskDir), 'implementer')!;
      finishActiveRun({
        taskDir: task.taskDir,
        role: 'implementer',
        sessionId: implementerRun.sessionId,
        sessionFile: implementerRun.sessionFile,
        status: 'done',
        verdict: 'na',
        reason: '初版实现',
      });

      // 第 1 轮独立审查判 rework
      await dispatchRole(context, { role: 'reviewer' });
      writeRunReportAndObservation({
        taskDir: task.taskDir,
        role: 'reviewer',
        verdict: 'rework',
        responseModel: 'gpt-5-2026',
        family: 'openai',
      });
      let reviewerRun = getCurrentRunForRole(loadTask(task.taskDir), 'reviewer')!;
      finishActiveRun({
        taskDir: task.taskDir,
        role: 'reviewer',
        sessionId: reviewerRun.sessionId,
        sessionFile: reviewerRun.sessionFile,
        status: 'done',
        verdict: 'rework',
        reason: '需要修改返回值',
      });
      assert.equal(deriveWorkflowState(loadTask(task.taskDir)).phase, 'rework_required');

      // 返修（第 2 轮实施）完成后，状态必须进入 ready_to_review（不再被第 1 轮 rework 卡住）
      await dispatchRole(context, { role: 'implementer', rework: true, reason: '修改返回值' });
      writeFileSync(resolve(fixture.repo, 'src.ts'), 'export const value = 20;\n');
      writeRunReportAndObservation({
        taskDir: task.taskDir,
        role: 'implementer',
        responseModel: 'claude-sonnet-4-5',
        family: 'claude',
      });
      implementerRun = getCurrentRunForRole(loadTask(task.taskDir), 'implementer')!;
      finishActiveRun({
        taskDir: task.taskDir,
        role: 'implementer',
        sessionId: implementerRun.sessionId,
        sessionFile: implementerRun.sessionFile,
        status: 'done',
        verdict: 'na',
        reason: '返修完成',
      });
      assert.equal(deriveWorkflowState(loadTask(task.taskDir)).phase, 'ready_to_review');

      // 第 2 轮独立复审判 pass
      await dispatchRole(context, { role: 'reviewer' });
      writeRunReportAndObservation({
        taskDir: task.taskDir,
        role: 'reviewer',
        verdict: 'pass',
        responseModel: 'gpt-5-2026',
        family: 'openai',
      });
      reviewerRun = getCurrentRunForRole(loadTask(task.taskDir), 'reviewer')!;
      finishActiveRun({
        taskDir: task.taskDir,
        role: 'reviewer',
        sessionId: reviewerRun.sessionId,
        sessionFile: reviewerRun.sessionFile,
        status: 'done',
        verdict: 'pass',
        reason: '复审通过',
      });
      assert.equal(deriveWorkflowState(loadTask(task.taskDir)).phase, 'awaiting_code_approval');

      // 审查通过后代码又发生变动 -> review_stale -> revalidate -> 第 3 轮实施 -> 自动进入 ready_to_review
      writeFileSync(resolve(fixture.repo, 'src.ts'), 'export const value = 30;\n');
      assert.equal(deriveWorkflowState(loadTask(task.taskDir)).phase, 'review_stale');

      await revalidateCurrentVersion({
        taskDir: task.taskDir,
        mainSessionId,
        dialog: { hasUI: true, ui: { confirm: async () => true } },
      });
      assert.equal(deriveWorkflowState(loadTask(task.taskDir)).phase, 'rework_required');

      await dispatchRole(context, { role: 'implementer' });
      writeRunReportAndObservation({
        taskDir: task.taskDir,
        role: 'implementer',
        responseModel: 'claude-sonnet-4-5',
        family: 'claude',
      });
      implementerRun = getCurrentRunForRole(loadTask(task.taskDir), 'implementer')!;
      finishActiveRun({
        taskDir: task.taskDir,
        role: 'implementer',
        sessionId: implementerRun.sessionId,
        sessionFile: implementerRun.sessionFile,
        status: 'done',
        verdict: 'na',
        reason: '按最新代码完成核验',
      });
      // 重验实施完成后不再卡回 review_stale，而是正常进入 ready_to_review
      assert.equal(deriveWorkflowState(loadTask(task.taskDir)).phase, 'ready_to_review');
    } finally {
      fixture.cleanup();
    }
  });

  test('开启 requireCrossFamilyReview 时，主会话审查和最终检查都会拦截绕过', async () => {
    const fixture = createTempRepo();
    try {
      const { task, mainSessionId, mainSessionFile } = bootstrapTask(fixture, {
        profile: { policy: { requireCrossFamilyReview: true, maxReworks: 2 } },
      });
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
      writeFileSync(resolve(fixture.repo, 'src.ts'), 'export const value = 99;\n');
      writeRunReportAndObservation({
        taskDir: task.taskDir,
        role: 'implementer',
        responseModel: 'claude-sonnet-4-5',
        family: 'claude',
      });
      const implementerRun = getCurrentRunForRole(loadTask(task.taskDir), 'implementer')!;
      finishActiveRun({
        taskDir: task.taskDir,
        role: 'implementer',
        sessionId: implementerRun.sessionId,
        sessionFile: implementerRun.sessionFile,
        status: 'done',
        verdict: 'na',
        reason: '完成',
      });

      generateTaskDiff(task.taskDir, { role: 'main', sessionId: mainSessionId });

      assert.throws(
        () =>
          recordMainReview({
            taskDir: task.taskDir,
            mainSessionId,
            verdict: 'pass',
            reason: '试图绕过',
          }),
        /independent_review_required/,
      );

      updateTaskInTransaction(task.taskDir, (draft) => {
        draft.entry.mainReview = {
          id: 'fake-main-review',
          mode: 'main',
          verdict: 'pass',
          reason: '手动注入',
          tree: computeTreeHash(draft.repo, draft.base),
          implementationRunId: implementerRun.runId,
          diffPatch: draft.diffArtifacts!.patchPath,
          diffSha256: draft.diffArtifacts!.patchSha256,
          reviewerSessionId: mainSessionId,
          recordedAt: new Date().toISOString(),
        };
      });
      assert.throws(
        () => checkTaskGate(loadTask(task.taskDir), 'technical'),
        /independent_review_required/,
      );

      await dispatchRole(context, { role: 'reviewer' });
      writeRunReportAndObservation({
        taskDir: task.taskDir,
        role: 'reviewer',
        verdict: 'pass',
        responseModel: 'gpt-5-2026',
        family: 'openai',
      });
      const reviewerRun = getCurrentRunForRole(loadTask(task.taskDir), 'reviewer')!;
      finishActiveRun({
        taskDir: task.taskDir,
        role: 'reviewer',
        sessionId: reviewerRun.sessionId,
        sessionFile: reviewerRun.sessionFile,
        status: 'done',
        verdict: 'pass',
        reason: '审查通过',
      });

      const technicalResult = checkTaskGate(loadTask(task.taskDir), 'technical');
      assert.equal(technicalResult.reviewMode, 'independent');

      await approveCurrentVersion({
        taskDir: task.taskDir,
        mainSessionId,
        dialog: { hasUI: true, ui: { confirm: async () => true } },
      });
      assert.equal(deriveWorkflowState(loadTask(task.taskDir)).phase, 'ready_to_deliver');
    } finally {
      fixture.cleanup();
    }
  });

  test('两阶段交接（handoff）取消或异常时原会话不丢失，成功后旧会话退役', () => {
    const fixture = createTempRepo();
    try {
      const { task, mainSessionId } = bootstrapTask(fixture);
      beginMainHandoff(task.taskDir, mainSessionId);
      cancelMainHandoff(task.taskDir, mainSessionId);
      const afterCancel = loadTask(task.taskDir);
      assert.equal(afterCancel.entry.mainSessionId, mainSessionId);
      assert.equal(afterCancel.retiredSessions.includes(mainSessionId), false);

      beginMainHandoff(task.taskDir, mainSessionId);
      const newSessionFile = createSessionFile(fixture.sessionsDir, 'main-sess-2');
      attachSessionToTask({
        taskDir: task.taskDir,
        role: 'main',
        sessionId: 'main-sess-2',
        sessionFile: newSessionFile,
      });
      const afterTransfer = loadTask(task.taskDir);
      assert.equal(afterTransfer.entry.mainSessionId, 'main-sess-2');
      assert.ok(afterTransfer.retiredSessions.includes(mainSessionId));
    } finally {
      fixture.cleanup();
    }
  });

  test('本地开放权限：读和 bash 全角色放开，仅 write/edit 按角色防呆且 workflow_check 仅限 main/implementer/tester', async () => {
    const fixture = createTempRepo();
    try {
      const { task, mainSessionId, mainSessionFile } = bootstrapTask(fixture, {
        profile: { allowedPaths: ['src.ts'] },
      });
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
      const latest = loadTask(task.taskDir);
      const implementerRun = getCurrentRunForRole(latest, 'implementer')!;

      assert.equal(
        checkToolAccess({ task: latest, role: 'main', sessionId: mainSessionId, toolName: 'bash' })
          .allowed,
        true,
      );
      assert.equal(
        checkToolAccess({
          task: latest,
          role: 'reviewer',
          sessionId: 'rev-1',
          toolName: 'read',
          inputPath: '/tmp/any.txt',
        }).allowed,
        true,
      );
      assert.equal(
        checkToolAccess({
          task: latest,
          role: 'reviewer',
          sessionId: 'rev-1',
          toolName: 'workflow_check',
        }).allowed,
        false,
      );
      assert.equal(
        checkToolAccess({
          task: latest,
          role: 'reviewer',
          sessionId: 'rev-1',
          toolName: 'workflow_checkpoint',
        }).allowed,
        false,
      );
      const mainTaskFileDecision = checkToolAccess({
        task: latest,
        role: 'main',
        sessionId: mainSessionId,
        toolName: 'write',
        inputPath: resolve(latest.taskDir, 'rework-1.md'),
      });
      assert.equal(mainTaskFileDecision.allowed, false);
      assert.match(mainTaskFileDecision.reason ?? '', /task_dir_write_not_allowed/);
      assert.equal(
        checkToolAccess({
          task: latest,
          role: 'main',
          sessionId: mainSessionId,
          toolName: 'edit',
          inputPath: 'src.ts',
        }).allowed,
        false,
      );
      assert.equal(
        checkToolAccess({
          task: latest,
          role: 'main',
          sessionId: mainSessionId,
          toolName: 'write',
          inputPath: getStateDbPath(latest.taskDir),
        }).allowed,
        false,
      );
      assert.equal(
        checkToolAccess({
          task: latest,
          role: 'implementer',
          sessionId: implementerRun.sessionId,
          sessionFile: implementerRun.sessionFile,
          toolName: 'edit',
          inputPath: 'src.ts',
        }).allowed,
        true,
      );
      assert.equal(
        checkToolAccess({
          task: latest,
          role: 'implementer',
          sessionId: implementerRun.sessionId,
          sessionFile: implementerRun.sessionFile,
          toolName: 'edit',
          inputPath: 'other.ts',
        }).allowed,
        false,
      );
    } finally {
      fixture.cleanup();
    }
  });

  test('并发生成差异不会互相删掉临时目录，范围扩展与终止清理按预期工作', async () => {
    const fixture = createTempRepo({ 'extra.ts': 'export const extra = 1;\n' });
    try {
      const { task, mainSessionId, mainSessionFile } = bootstrapTask(fixture, {
        profile: { allowedPaths: ['src.ts'] },
      });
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

      const expanded = expandTaskScope(task.taskDir, {
        paths: ['extra.ts'],
        runId: 'prepare',
        reference: '用户确认扩大范围',
      });
      assert.deepEqual(expanded, ['src.ts', 'extra.ts']);

      writeFileSync(resolve(fixture.repo, 'extra.ts'), 'export const extra = 2;\n');
      const [diff1, diff2] = await Promise.all([
        Promise.resolve().then(() => generateTaskDiff(task.taskDir)),
        Promise.resolve().then(() => generateTaskDiff(task.taskDir)),
      ]);
      assert.equal(diff1.tree, diff2.tree);
      assert.deepEqual(
        diff1.paths.map((item) => item.path),
        ['extra.ts'],
      );

      const stopped = await stopTask({
        ...context,
        status: 'cancelled',
        reason: '测试取消',
      });
      assert.equal(stopped.status, 'cancelled');
      assert.equal(deriveWorkflowState(loadTask(task.taskDir)).phase, 'stopped');
    } finally {
      fixture.cleanup();
    }
  });

  test('workflow_decision 状态机：选项作答、自由输入、否决与未答的全部落账', async () => {
    const question = { id: 'lib-choice', question: '用哪个库？', options: ['A 库', 'B 库'] };

    const headless = await promptForDecision({
      dialog: { hasUI: false, ui: { confirm: async () => true } },
      ...question,
    });
    assert.deepEqual(headless, { status: 'proposed' });

    const pickedOption = await promptForDecision({
      dialog: {
        hasUI: true,
        ui: {
          confirm: async () => true,
          select: async (_title, options) => {
            assert.deepEqual(options, ['B 库（推荐）', 'A 库', '其他（自由输入）']);
            return 'A 库';
          },
          input: async () => undefined,
        },
      },
      ...question,
      recommendedOption: 'B 库',
    });
    assert.deepEqual(pickedOption, { status: 'answered', answer: 'A 库', answerKind: 'option' });

    const pickedRecommended = await promptForDecision({
      dialog: {
        hasUI: true,
        ui: {
          confirm: async () => true,
          select: async () => 'B 库（推荐）',
          input: async () => undefined,
        },
      },
      ...question,
      recommendedOption: 'B 库',
    });
    assert.deepEqual(pickedRecommended, {
      status: 'answered',
      answer: 'B 库',
      answerKind: 'option',
    });

    const customText = await promptForDecision({
      dialog: {
        hasUI: true,
        ui: {
          confirm: async () => true,
          select: async () => '其他（自由输入）',
          input: async () => ' 应该用 C 库 ',
        },
      },
      ...question,
    });
    assert.deepEqual(customText, {
      status: 'answered',
      answer: '应该用 C 库',
      answerKind: 'custom',
    });

    const customEmpty = await promptForDecision({
      dialog: {
        hasUI: true,
        ui: {
          confirm: async () => true,
          select: async () => '其他（自由输入）',
          input: async () => undefined,
        },
      },
      ...question,
    });
    assert.equal(customEmpty.status, 'rejected');
    assert.ok(customEmpty.answer);

    const dismissed = await promptForDecision({
      dialog: {
        hasUI: true,
        ui: {
          confirm: async () => true,
          select: async () => undefined,
          input: async () => undefined,
        },
      },
      ...question,
    });
    assert.deepEqual(dismissed, { status: 'proposed' });

    const confirmed = await promptForDecision({
      dialog: { hasUI: true, ui: { confirm: async () => true, input: async () => undefined } },
      id: 'api-shape',
      question: '接口签名这样定可以吗？',
    });
    assert.deepEqual(confirmed, { status: 'confirmed' });

    const declinedWithReason = await promptForDecision({
      dialog: {
        hasUI: true,
        ui: { confirm: async () => false, input: async () => '改成接收对象参数' },
      },
      id: 'api-shape',
      question: '接口签名这样定可以吗？',
    });
    assert.deepEqual(declinedWithReason, {
      status: 'rejected',
      answer: '改成接收对象参数',
    });

    const declinedNoReason = await promptForDecision({
      dialog: {
        hasUI: true,
        ui: { confirm: async () => false, input: async () => undefined },
      },
      id: 'api-shape',
      question: '接口签名这样定可以吗？',
    });
    assert.equal(declinedNoReason.status, 'rejected');
    assert.ok(declinedNoReason.answer);
  });

  test('decision 待决集合（proposed/rejected）阻塞派发与门径，按 id 复写后放行', async () => {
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

      recordDecision({
        taskDir: task.taskDir,
        mainSessionId,
        id: 'schema-split',
        question: '表结构要不要拆分？',
        options: ['拆分', '不拆'],
        recommendedOption: '拆分',
        status: 'rejected',
        answer: '先不拆，保持单表',
      });
      let latest = loadTask(task.taskDir);
      const record = latest.decisions.find((item) => item.id === 'schema-split')!;
      assert.deepEqual(record.options, ['拆分', '不拆']);
      assert.equal(record.recommendedOption, '拆分');
      assert.equal(record.answer, '先不拆，保持单表');
      assert.ok(latest.history.some((item) => item.kind === 'decision_rejected'));
      assert.equal(deriveWorkflowState(latest).phase, 'decisions_pending');
      await assert.rejects(dispatchRole(context, { role: 'implementer' }), /decisions_pending/);
      assert.throws(() => checkTaskGate(latest, 'technical'), /decisions_pending/);

      recordDecision({
        taskDir: task.taskDir,
        mainSessionId,
        id: 'schema-split',
        question: '维持单表，确认？',
        status: 'confirmed',
      });
      latest = loadTask(task.taskDir);
      assert.equal(latest.decisions.length, 1);
      assert.equal(latest.decisions[0].status, 'confirmed');
      assert.equal(latest.decisions[0].options, undefined);
      assert.equal(deriveWorkflowState(latest).phase, 'ready_to_implement');
      const dispatched = await dispatchRole(context, { role: 'implementer' });
      assert.equal(dispatched.status, 'dispatched');
    } finally {
      fixture.cleanup();
    }
  });

  test('recordDecision 参数校验与按 id 复写', () => {
    const fixture = createTempRepo();
    try {
      const { task, mainSessionId } = bootstrapTask(fixture);
      const base = { taskDir: task.taskDir, mainSessionId, id: 'd1', question: '问题？' };

      assert.throws(
        () => recordDecision({ ...base, status: 'answered', options: ['只有一个'] }),
        /decision_answer_required|decision_options_invalid/,
      );
      assert.throws(
        () =>
          recordDecision({
            ...base,
            status: 'answered',
            answer: 'A',
            answerKind: 'option',
            options: ['A', 'B'],
            recommendedOption: 'C',
          }),
        /decision_recommended_option_invalid/,
      );
      assert.throws(
        () => recordDecision({ ...base, status: 'confirmed', recommendedOption: 'A' }),
        /decision_recommended_option_invalid/,
      );
      assert.throws(
        () => recordDecision({ ...base, status: 'confirmed', answer: '不该有' }),
        /decision_answer_invalid/,
      );
      assert.throws(
        () =>
          recordDecision({
            ...base,
            status: 'proposed',
            options: ['其他（自由输入）', 'B'],
          }),
        /decision_options_invalid/,
      );

      recordDecision({
        ...base,
        status: 'answered',
        answer: '选 B',
        answerKind: 'option',
        options: ['A', 'B'],
      });
      recordDecision({ ...base, status: 'proposed' });
      const latest = loadTask(task.taskDir);
      assert.equal(latest.decisions.length, 1);
      assert.equal(latest.decisions[0].status, 'proposed');
      assert.equal(latest.decisions[0].answer, undefined);
    } finally {
      fixture.cleanup();
    }
  });

  test('默认策略、惰性基线与快速差异、rework 长度区分与 checkpoint 自动对齐', async () => {
    assert.equal(DEFAULT_POLICY.contextTokens, 160_000);
    assert.equal(DEFAULT_POLICY.toolChars, 32_000);

    const fixture = createTempRepo({
      'clean.ts': 'export const c = 1;\n',
      'dirty.ts': 'export const d = 1;\n',
    });
    try {
      writeFileSync(resolve(fixture.repo, 'dirty.ts'), 'export const d = 2;\n');
      const { task, mainSessionId, mainSessionFile } = bootstrapTask(fixture, {
        goal: '行一\n行二',
        profile: { allowedPaths: ['src.ts'] },
      });

      const manifestBefore = validateBaseline(task);
      assert.deepEqual(Object.keys(manifestBefore.paths), []);

      // 扩大范围到全仓：干净 tracked 文件不落盘，脏文件 dirty.ts 仅在此前已有修改才落盘
      expandTaskScope(task.taskDir, {
        paths: [],
        runId: 'prepare',
        reference: '扩大至全仓',
      });
      const expandedTask = loadTask(task.taskDir);
      const manifestAfter = validateBaseline(expandedTask);
      assert.deepEqual(Object.keys(manifestAfter.paths), ['dirty.ts']);

      // clean.ts 从 task.base 按需读取
      const initialClean = readInitialSnapshot(expandedTask.taskDir, { path: 'clean.ts' });
      assert.equal(initialClean.exists, true);
      assert.match(initialClean.content ?? '', /c = 1/);

      // 把初始脏文件 dirty.ts 改回 HEAD 内容时，相对任务开始仍算净改动
      writeFileSync(resolve(fixture.repo, 'dirty.ts'), 'export const d = 1;\n');
      writeFileSync(resolve(fixture.repo, 'clean.ts'), 'export const c = 2;\n');
      writeFileSync(resolve(fixture.repo, 'added.ts'), 'export const a = 1;\n');
      const diff = generateTaskDiff(expandedTask.taskDir, {
        role: 'main',
        sessionId: mainSessionId,
      });
      assert.deepEqual(
        diff.paths.map((item) => item.path),
        ['added.ts', 'clean.ts', 'dirty.ts'],
      );

      // saveCheckpoint 省略或 CRLF goal 时自动对齐，真不一致才拒
      const cp1 = saveCheckpoint(expandedTask.taskDir, {
        constraints: ['不提交'],
        decisions: [],
        unresolved: [],
        checks: [],
        risks: [],
        evidence: [],
        review: '未开始',
      });
      assert.equal(cp1.goal, '行一\n行二');
      const cp2 = saveCheckpoint(expandedTask.taskDir, {
        goal: '  行一\r\n行二  ',
        constraints: [],
        decisions: [],
        unresolved: [],
        checks: [],
        risks: [],
        evidence: [],
        review: '已对齐',
      });
      assert.equal(cp2.goal, '行一\n行二');
      assert.throws(
        () =>
          saveCheckpoint(expandedTask.taskDir, {
            goal: '别的目标',
            constraints: [],
            decisions: [],
            unresolved: [],
            checks: [],
            risks: [],
            evidence: [],
            review: '错',
          }),
        /checkpoint_goal_mismatch/,
      );

      // dispatchRole rework empty vs too long
      const fake = createFakeHerdr(expandedTask.taskDir, fixture.sessionsDir);
      const context = {
        taskDir: expandedTask.taskDir,
        mainSessionId,
        mainSessionFile,
        managed: true,
        extensionPath: '/fake/ext.ts',
        command: fake.command,
        delay: async () => undefined,
      };
      await dispatchRole(context, { role: 'implementer' });
      writeRunReportAndObservation({
        taskDir: expandedTask.taskDir,
        role: 'implementer',
        responseModel: 'claude-sonnet-4-5',
        family: 'claude',
      });
      const implRun = getCurrentRunForRole(loadTask(expandedTask.taskDir), 'implementer')!;
      finishActiveRun({
        taskDir: expandedTask.taskDir,
        role: 'implementer',
        sessionId: implRun.sessionId,
        sessionFile: implRun.sessionFile,
        status: 'done',
        verdict: 'na',
        reason: '完成',
      });
      recordMainReview({
        taskDir: expandedTask.taskDir,
        mainSessionId,
        verdict: 'rework',
        reason: '需要修改',
      });
      await assert.rejects(
        dispatchRole(context, { role: 'implementer', rework: true, reason: '   ' }),
        /reason_required/,
      );
      await assert.rejects(
        dispatchRole(context, { role: 'implementer', rework: true, reason: 'x'.repeat(2001) }),
        /reason_too_long/,
      );
    } finally {
      fixture.cleanup();
    }
  });

  test('B1 回归：awaiting_approval 阶段不死锁，仍可补充派发 tester 且重复 finalizeDelivery 幂等', async () => {
    const fixture = createTempRepo();
    try {
      const { task, mainSessionId, mainSessionFile } = bootstrapTask(fixture, {
        profile: {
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
            tester: {
              provider: 'anthropic',
              model: 'claude-sonnet',
              thinking: 'low',
              family: 'claude',
            },
          },
        },
      });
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
      writeFileSync(resolve(fixture.repo, 'src.ts'), 'export const value = 42;\n');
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
        reason: '实施完成',
      });

      generateTaskDiff(task.taskDir, { role: 'main', sessionId: mainSessionId });
      recordMainReview({
        taskDir: task.taskDir,
        mainSessionId,
        verdict: 'pass',
        reason: '主会话审查通过',
      });

      const waiting = await finalizeDelivery(context);
      assert.equal(waiting.status, 'awaiting_user');
      assert.equal(loadTask(task.taskDir).stage, 'awaiting_approval');
      assert.equal(loadTask(task.taskDir).status, 'working');

      // 在 awaiting_approval 状态下仍可继续派发 tester 而不报 task_not_working，且保留 awaiting_approval 阶段
      const testerDispatched = await dispatchRole(context, { role: 'tester' });
      assert.equal(testerDispatched.status, 'dispatched');
      assert.equal(loadTask(task.taskDir).stage, 'awaiting_approval');

      writeRunReportAndObservation({
        taskDir: task.taskDir,
        role: 'tester',
        responseModel: 'claude-sonnet-4-5',
        family: 'claude',
      });
      const testerRun = getCurrentRunForRole(loadTask(task.taskDir), 'tester')!;
      finishActiveRun({
        taskDir: task.taskDir,
        role: 'tester',
        sessionId: testerRun.sessionId,
        sessionFile: testerRun.sessionFile,
        status: 'done',
        verdict: 'na',
        reason: '独立测试验证通过',
      });

      await approveCurrentVersion({
        taskDir: task.taskDir,
        mainSessionId,
        dialog: { hasUI: true, ui: { confirm: async () => true } },
      });

      const firstDeliver = await finalizeDelivery(context);
      assert.equal(firstDeliver.status, 'delivered');
      const secondDeliver = await finalizeDelivery(context);
      assert.equal(secondDeliver.status, 'delivered');
      const deliveredEvents = loadTask(task.taskDir).history.filter(
        (item) => item.kind === 'task_delivered',
      );
      assert.equal(deliveredEvents.length, 1);
    } finally {
      fixture.cleanup();
    }
  });

  test('B2 & H2 回归：规范化表保留全量轮次历史、task.json 与 .notify 同步且 outbox 增量投递', async () => {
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
      writeFileSync(resolve(fixture.repo, 'src.ts'), 'export const value = 1;\n');
      writeRunReportAndObservation({
        taskDir: task.taskDir,
        role: 'implementer',
        responseModel: 'claude-sonnet-4-5',
        family: 'claude',
      });
      const run1 = getCurrentRunForRole(loadTask(task.taskDir), 'implementer')!;
      finishActiveRun({
        taskDir: task.taskDir,
        role: 'implementer',
        sessionId: run1.sessionId,
        sessionFile: run1.sessionFile,
        status: 'partial',
        verdict: 'na',
        reason: '首轮部分完成',
      });

      await dispatchRole(context, { role: 'implementer', resume: true, reason: '继续完成' });
      const latest = loadTask(task.taskDir);
      const implRuns = latest.runs.filter((item) => item.role === 'implementer');
      assert.equal(implRuns.length, 2);
      assert.equal(getCurrentRunForRole(latest, 'implementer')?.generation, 2);

      // 并发事务后 task.json 与 DB revision 一致且 .notify 存在
      await Promise.all([
        Promise.resolve().then(() =>
          updateTaskInTransaction(task.taskDir, (draft) => {
            draft.goal = '更新目标 A';
          }),
        ),
        Promise.resolve().then(() =>
          updateTaskInTransaction(task.taskDir, (draft) => {
            draft.goal = '更新目标 B';
          }),
        ),
      ]);
      const finalTask = loadTask(task.taskDir);
      const exported = JSON.parse(readFileSync(getSnapshotJsonPath(task.taskDir), 'utf8')) as {
        revision: number;
      };
      assert.equal(exported.revision, finalTask.revision);
      assert.ok(existsSync(getNotifySignalPath(task.taskDir)));

      // Outbox 增量投递验证
      const run2 = getCurrentRunForRole(finalTask, 'implementer')!;
      assert.equal(recordAgentNotice(task.taskDir, run2.runId, 'agent_idle_without_finish'), true);
      const pending = listPendingTaskEvents(task.taskDir);
      assert.equal(pending.length, 1);
      markTaskEventsDelivered(task.taskDir, [pending[0].id]);
      assert.equal(listPendingTaskEvents(task.taskDir).length, 0);
    } finally {
      fixture.cleanup();
    }
  });

  test('B3 回归：write/edit 路径按调用方 workingDirectory 解析而非硬编码仓库根', async () => {
    const fixture = createTempRepo({
      'packages/sub/src/index.ts': 'export const ok = true;\n',
      'src/index.ts': 'export const rootFile = true;\n',
    });
    try {
      const { task, mainSessionId, mainSessionFile } = bootstrapTask(fixture, {
        profile: { allowedPaths: ['packages/sub/'] },
      });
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
      const latest = loadTask(task.taskDir);
      const implRun = getCurrentRunForRole(latest, 'implementer')!;

      const subDirAllowed = checkToolAccess({
        task: latest,
        role: 'implementer',
        sessionId: implRun.sessionId,
        sessionFile: implRun.sessionFile,
        workingDirectory: resolve(fixture.repo, 'packages/sub'),
        toolName: 'edit',
        inputPath: 'src/index.ts',
      });
      assert.equal(subDirAllowed.allowed, true);

      const rootBlocked = checkToolAccess({
        task: latest,
        role: 'implementer',
        sessionId: implRun.sessionId,
        sessionFile: implRun.sessionFile,
        workingDirectory: fixture.repo,
        toolName: 'edit',
        inputPath: 'src/index.ts',
      });
      assert.equal(rootBlocked.allowed, false);
      assert.match(rootBlocked.reason ?? '', /path_outside_scope/);
    } finally {
      fixture.cleanup();
    }
  });

  test('状态机转移表与纯函数 VerificationBaseline 评估器支持可配置基线与无人工批准交付', () => {
    assert.equal(
      transitionTaskStage('awaiting_approval', { type: 'dispatch_started', role: 'tester' }),
      'awaiting_approval',
    );
    assert.equal(
      transitionTaskStage('awaiting_approval', { type: 'dispatch_started', role: 'implementer' }),
      'active',
    );
    assert.equal(
      transitionTaskStage('in_review', { type: 'review_recorded', verdict: 'rework' }),
      'active',
    );
    assert.throws(
      () => transitionTaskStage('delivered', { type: 'dispatch_started', role: 'implementer' }),
      /task_already_terminal/,
    );

    const fixture = createTempRepo();
    try {
      const { task } = bootstrapTask(fixture, {
        profile: {
          policy: {
            requireCrossFamilyReview: false,
            verificationBaseline: { requiredChecks: [], reviewRequirement: 'none' },
            delivery: {
              action: 'local_only',
              requireUserApproval: false,
              protectedBranches: ['main'],
            },
          },
        },
      });
      const doneRun = {
        runId: 'run-1',
        role: 'implementer' as const,
        generation: 1,
        status: 'done' as const,
        verdict: 'na' as const,
        phase: 'implementer',
        reason: 'delegated_task',
        thinking: 'medium',
        sessionId: 'sess-1',
        sessionFile: '/tmp/s1.jsonl',
        offsetBytes: 0,
        prefixHash: 'abc',
        reportPath: '/tmp/r1.md',
        initialTree: task.base,
        tree: task.base,
        modelEvidence: {
          runId: 'run-1',
          sessionId: 'sess-1',
          models: ['claude-sonnet-4-5'],
          issues: [],
          observations: 1,
          actualModelSource: 'assistant.responseModel' as const,
          expectedResponseModel: null,
          family: 'claude',
          frozen: true,
          valid: true,
        },
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      };
      const mutatedTask = { ...task, runs: [doneRun] };
      applyTaskStageTransition(mutatedTask, { type: 'implementation_finished', status: 'done' });
      assert.equal(mutatedTask.stage, 'in_review');

      const evaluation = evaluateVerificationBaseline({
        task: mutatedTask,
        currentTreeHash: task.base,
        currentGitState: task.gitStart,
        implementerRun: doneRun,
        reviewerRun: undefined,
        latestChecks: {},
        checkLogDigestsValid: {},
        runIntegrity: {
          'run-1': {
            reportValid: true,
            sessionValid: true,
            implementationEvidenceValid: true,
          },
        },
        mainReviewDiffValid: false,
        isSameGitState: () => true,
        isKnownModelName: (value): value is string => typeof value === 'string' && value.length > 0,
        isDecisionPending: () => false,
        isDispatchPending: () => false,
        activeCheckAttempt: undefined,
      });
      assert.equal(evaluation.technicalPassed, true);
      assert.equal(evaluation.readyForDelivery, true);
      assert.deepEqual(evaluation.blockers, []);
    } finally {
      fixture.cleanup();
    }
  });
});
