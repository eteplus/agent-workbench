import { existsSync, readFileSync } from 'node:fs';

import { executeDeliveryPolicy } from '#adapters/workspace/git-delivery-executor';
import {
  cleanupTaskWorktree,
  resolveWorkspaceProvider,
} from '#adapters/workspace/worktree-workspace-provider';
import { getCurrentTimestamp } from '#base/clock';
import { hashBytes, hashJson } from '#base/crypto';
import { assertCondition, formatErrorMessage } from '#base/errors';
import { isNonEmptyText } from '#base/guards';
import type {
  ApprovalRecord,
  DeliveryExecutionResult,
  MainReviewRecord,
  RevalidationRecord,
  ReviewVerdict,
  WorktreeCleanupResult,
} from '#base/types';
import {
  evaluateTaskBaseline,
  getActiveCheckAttempt,
  getCurrentReviewerRun,
  getCurrentRunForRole,
  getStaleReviewTree,
  isDispatchPending,
  isTerminalTask,
  verifyRunEvidence,
} from '#domain/gates';
import {
  formatScopeDescription,
  getTaskWorkingRoot,
  isPathInScope,
  isRepoRelativePath,
} from '#domain/paths';
import { summarizeChecks } from '#domain/profile';
import { formatTaskGoalPreview } from '#domain/task-goal';
import { applyTaskStageTransition } from '#domain/task-state-machine';
import {
  assertBaselineSatisfied,
  resolveDeliveryPolicy,
  resolveVerificationBaseline,
} from '#domain/verification-baseline';
import {
  computeTreeHash,
  isSameGitState,
  isValidGitState,
  listGitStateChanges,
  readGitState,
  runGit,
  splitNullSeparatedPaths,
} from '#git/client';
import type { UserPromptPort } from '#ports/user-prompt';
import { loadTask, updateTaskInTransaction } from '#store/sqlite-store';

import { recoverCrashedChecks } from './check-service.ts';
import {
  cleanupTaskPanes,
  cleanupTerminalArtifacts,
  type CleanupPanesOptions,
} from './cleanup-service.ts';
import { writeUsageSnapshot } from './observation-service.ts';
import { assertMainSessionOwner } from './task-service.ts';

export type ConfirmDialog = UserPromptPort;

export function recordMainReview(params: {
  taskDir: string;
  mainSessionId: string;
  verdict: ReviewVerdict;
  reason: string;
}): MainReviewRecord {
  assertCondition(['pass', 'rework', 'fail', 'human'].includes(params.verdict), 'bad_verdict');
  assertCondition(isNonEmptyText(params.reason, 4000), 'review_reason_required');

  recoverCrashedChecks(params.taskDir);
  const task = loadTask(params.taskDir);
  assertMainSessionOwner(task, params.mainSessionId);
  assertCondition(!isTerminalTask(task), 'task_not_working');

  const baseline = resolveVerificationBaseline(task);
  assertCondition(
    baseline.reviewRequirement !== 'cross_family_independent' &&
      baseline.reviewRequirement !== 'independent',
    'independent_review_required: 本项目已开启独立审查要求，不能由主会话替代审查，请调用 workflow_dispatch 分派 reviewer',
  );

  assertCondition(!isDispatchPending(task.entry.operation), 'dispatch_uncertain_do_not_retry');
  assertCondition(!getActiveCheckAttempt(task), 'check_active_or_uncertain');
  assertCondition(
    !task.runs.some((run) => run.status === 'running'),
    'finish_existing_run_before_review',
  );

  const implementerRun = getCurrentRunForRole(task, 'implementer');
  assertCondition(implementerRun, 'implementation_missing');
  assertCondition(
    !getCurrentReviewerRun(task, implementerRun),
    'independent_review_already_started',
  );

  const currentTree = computeTreeHash(getTaskWorkingRoot(task), task.base);
  verifyRunEvidence(task, implementerRun, 'verify', currentTree);

  const diff = task.diffArtifacts;
  assertCondition(
    diff &&
      diff.tree === currentTree &&
      diff.mainRequestedBySessionId === params.mainSessionId &&
      existsSync(diff.patchPath) &&
      hashBytes(readFileSync(diff.patchPath)) === diff.patchSha256,
    'main_review_requires_current_diff: 请先调用 workflow_diff 查看当前版本的实际差异，再记录审查结论',
  );

  const now = getCurrentTimestamp();
  const record: MainReviewRecord = {
    id: `main-review-${hashJson({
      taskId: task.id,
      implementationRunId: implementerRun.runId,
      tree: currentTree,
      verdict: params.verdict,
      at: now,
    }).slice(0, 12)}`,
    mode: 'main',
    verdict: params.verdict,
    reason: params.reason.trim(),
    tree: currentTree,
    implementationRunId: implementerRun.runId,
    diffPatch: diff.patchPath,
    diffSha256: diff.patchSha256,
    reviewerSessionId: params.mainSessionId,
    recordedAt: now,
  };

  updateTaskInTransaction(task.taskDir, (draft) => {
    assertMainSessionOwner(draft, params.mainSessionId);
    assertCondition(!isTerminalTask(draft), 'task_not_working');
    draft.entry.mainReview = record;
    applyTaskStageTransition(draft, { type: 'review_recorded', verdict: params.verdict });
    draft.history.push({
      kind: 'main_review_recorded',
      role: 'main',
      runId: record.id,
      sessionId: params.mainSessionId,
      payload: { verdict: record.verdict, tree: record.tree, reason: record.reason },
      createdAt: now,
    });
  });

  return record;
}

export async function revalidateCurrentVersion(params: {
  taskDir: string;
  mainSessionId: string;
  dialog: ConfirmDialog;
  isCurrentBinding?: () => boolean;
}): Promise<RevalidationRecord> {
  assertCondition(params.dialog.hasUI, 'human_confirmation_required');
  recoverCrashedChecks(params.taskDir);

  const task = loadTask(params.taskDir);
  assertMainSessionOwner(task, params.mainSessionId);
  const currentTree = computeTreeHash(getTaskWorkingRoot(task), task.base);
  const staleTree = getStaleReviewTree(task, currentTree);
  assertCondition(staleTree, 'stale_review_version_required');
  assertCondition(!isDispatchPending(task.entry.operation), 'dispatch_uncertain_do_not_retry');
  assertCondition(!getActiveCheckAttempt(task), 'check_active_or_uncertain');
  assertCondition(!task.writer, 'writer_still_active');
  assertCondition(
    !task.runs.some((run) => run.status === 'running'),
    'finish_existing_run_before_dispatch',
  );

  const implementerRun = getCurrentRunForRole(task, 'implementer');
  assertCondition(implementerRun, 'implementation_missing');

  const confirmed = await params.dialog.ui.confirm(
    '当前代码相比已审查版本又有变动（确认重新核验，不是代码批准）',
    [
      `上次审查通过版本：${staleTree}`,
      `当前代码版本：${currentTree}`,
      `允许范围：${formatScopeDescription(task.allowedPaths)}`,
      `固定检查：${summarizeChecks(task).message}`,
      '确认后会回到实施阶段，由原实施会话按当前代码重新检查，并重新审查；不会批准代码，也不会执行提交或推送。',
    ].join('\n'),
  );
  assertCondition(confirmed, 'user_declined');
  assertCondition(params.isCurrentBinding?.() ?? true, 'workflow_binding_changed');

  const { result } = updateTaskInTransaction(
    task.taskDir,
    (draft) => {
      assertMainSessionOwner(draft, params.mainSessionId);
      assertCondition(params.isCurrentBinding?.() ?? true, 'workflow_binding_changed');
      const liveTree = computeTreeHash(getTaskWorkingRoot(draft), draft.base);
      assertCondition(
        liveTree === currentTree && getStaleReviewTree(draft, liveTree) === staleTree,
        'revalidation_version_changed',
      );
      assertCondition(!getActiveCheckAttempt(draft), 'check_active_or_uncertain');
      assertCondition(
        !draft.writer && !draft.runs.some((run) => run.status === 'running'),
        'revalidation_context_changed',
      );
      const previousReviewRunId =
        getCurrentReviewerRun(draft, implementerRun)?.runId ?? draft.entry.mainReview?.id;
      assertCondition(previousReviewRunId, 'review_missing');
      const now = getCurrentTimestamp();
      const revalidation: RevalidationRecord = {
        tree: currentTree,
        previousRunId: implementerRun.runId,
        previousReviewRunId,
        confirmedAt: now,
      };
      applyTaskStageTransition(draft, { type: 'revalidation_confirmed' });
      draft.entry.revalidation = revalidation;
      draft.entry.mainReview = null;
      draft.history.push({
        kind: 'version_revalidation',
        role: 'main',
        sessionId: params.mainSessionId,
        payload: { ...revalidation, previousTree: staleTree },
        createdAt: now,
      });
      return revalidation;
    },
    { expectedRevision: task.revision },
  );

  return result;
}

export async function approveCurrentVersion(params: {
  taskDir: string;
  mainSessionId: string;
  dialog: ConfirmDialog;
}): Promise<ApprovalRecord> {
  assertCondition(params.dialog.hasUI, 'human_confirmation_required');
  recoverCrashedChecks(params.taskDir);

  const task = loadTask(params.taskDir);
  assertMainSessionOwner(task, params.mainSessionId);
  assertCondition(!isTerminalTask(task), 'task_already_terminal');

  const workingRoot = getTaskWorkingRoot(task);
  const currentTree = computeTreeHash(workingRoot, task.base);
  const evaluation = evaluateTaskBaseline(task, currentTree);
  const technicalResult = assertBaselineSatisfied(evaluation, 'technical');

  const gitState = readGitState(workingRoot);
  const hasValidStart = isValidGitState(task.gitStart);
  const gitChanges = hasValidStart ? listGitStateChanges(task.gitStart, gitState) : [];
  const changeLabels: Record<'head' | 'branch' | 'index', string> = {
    head: '提交位置',
    branch: '当前分支',
    index: '暂存区内容',
  };

  function formatBranch(value: string | null): string {
    return value ?? '未在分支上';
  }

  const outsidePaths =
    task.allowedPaths.length === 0
      ? []
      : [
          ...new Set([
            ...splitNullSeparatedPaths(
              runGit(workingRoot, ['diff', '--name-only', '--no-renames', '-z', task.base]),
            ),
            ...splitNullSeparatedPaths(
              runGit(workingRoot, ['ls-files', '--others', '--exclude-standard', '-z']),
            ),
          ]),
        ]
          .filter(
            (relativePath) =>
              isRepoRelativePath(relativePath) && !isPathInScope(task.allowedPaths, relativePath),
          )
          .sort();

  const gitNotice =
    gitChanges.length > 0
      ? `Git 状态相比任务开始时有变化：${gitChanges.map((key) => changeLabels[key]).join('、')}\n开始时：提交 ${task.gitStart.head} / 分支 ${formatBranch(task.gitStart.branch)}\n当前：提交 ${gitState.head} / 分支 ${formatBranch(gitState.branch)}`
      : 'Git 状态与任务开始时一致。';

  const extraLines = [
    outsidePaths.length > 0
      ? `允许范围外可见改动：${outsidePaths.slice(0, 30).join('、')}${outsidePaths.length > 30 ? ` 等 ${outsidePaths.length} 项` : ''}。`
      : '',
  ].filter(Boolean);

  let reviewLabel = '免审查（按项目验证基线配置）';
  if (technicalResult.reviewMode === 'independent') {
    reviewLabel = '独立审查';
  } else if (technicalResult.reviewMode === 'main') {
    reviewLabel = '主会话审查';
  }

  const confirmed = await params.dialog.ui.confirm(
    '批准当前代码版本（不授权提交、推送或外部发布）',
    [
      formatTaskGoalPreview(task.goal),
      `当前版本：${currentTree}`,
      `允许范围：${formatScopeDescription(task.allowedPaths)}`,
      `固定检查：${summarizeChecks(task).message}`,
      `审查方式：${reviewLabel}`,
      gitNotice,
      ...extraLines,
      '请确认已经查看差异与审查报告；此确认只批准当前代码版本。',
    ].join('\n'),
  );
  assertCondition(confirmed, 'user_declined');

  const reviewRunId = technicalResult.reviewId ?? `baseline:${currentTree}`;

  const { result } = updateTaskInTransaction(
    task.taskDir,
    (draft) => {
      assertMainSessionOwner(draft, params.mainSessionId);
      assertCondition(!isTerminalTask(draft), 'task_already_terminal');
      const liveTree = computeTreeHash(getTaskWorkingRoot(draft), draft.base);
      const liveImplementerRun = getCurrentRunForRole(draft, 'implementer');
      const liveReviewId =
        getCurrentReviewerRun(draft, liveImplementerRun)?.runId ??
        draft.entry.mainReview?.id ??
        `baseline:${liveTree}`;
      assertCondition(
        liveTree === currentTree &&
          isSameGitState(readGitState(getTaskWorkingRoot(draft)), gitState) &&
          liveReviewId === reviewRunId,
        'approval_version_changed',
      );
      const now = getCurrentTimestamp();
      const record: ApprovalRecord = {
        id: hashJson({
          kind: 'code',
          taskId: draft.id,
          runId: reviewRunId,
          tree: currentTree,
          seq: draft.approvals.length,
        }).slice(0, 16),
        kind: 'code',
        taskId: draft.id,
        runId: reviewRunId,
        tree: currentTree,
        scope: [...draft.allowedPaths],
        gitState,
        evidence: {
          reference: `Pi 会话 ${params.mainSessionId} 通过 /workflow:approve 确认版本 ${currentTree}`,
        },
        recordedAt: now,
      };
      draft.approvals.push(record);
      draft.history.push({
        kind: 'approval_recorded',
        runId: record.runId,
        payload: { id: record.id, kind: record.kind, tree: record.tree ?? null },
        createdAt: now,
      });
      return record;
    },
    { expectedRevision: task.revision },
  );

  return result;
}

async function runTerminalCleanup(
  options: CleanupPanesOptions,
  workspaceMode: 'shared' | 'worktree' | undefined,
): Promise<{
  cleanup: unknown;
  cleanupError: string | null;
  artifacts: unknown;
  artifactError: string | null;
  worktreeCleanup: WorktreeCleanupResult | null;
}> {
  let cleanup: unknown = null;
  let cleanupError: string | null = null;
  try {
    cleanup = await cleanupTaskPanes(options);
  } catch (error) {
    cleanupError = formatErrorMessage(error);
  }

  let artifacts: unknown = null;
  let artifactError: string | null = null;
  try {
    artifacts = cleanupTerminalArtifacts(options.taskDir);
  } catch (error) {
    artifactError = formatErrorMessage(error);
  }

  const worktreeCleanup =
    workspaceMode === 'worktree' ? cleanupTaskWorktree(loadTask(options.taskDir)) : null;

  return { cleanup, cleanupError, artifacts, artifactError, worktreeCleanup };
}

export async function finalizeDelivery(
  options: CleanupPanesOptions & { mainSessionId: string },
): Promise<
  | {
      status: 'awaiting_user';
      checks: ReturnType<typeof summarizeChecks>;
      next: string;
    }
  | {
      status: 'push_failed';
      checks: ReturnType<typeof summarizeChecks>;
      delivery: DeliveryExecutionResult;
      next: string;
    }
  | {
      status: 'delivered';
      checks: ReturnType<typeof summarizeChecks>;
      delivery: DeliveryExecutionResult | null;
      worktreeCleanup: WorktreeCleanupResult | null;
      cleanup: unknown;
      cleanupError: string | null;
      artifacts: unknown;
      artifactError: string | null;
    }
> {
  recoverCrashedChecks(options.taskDir);
  const task = loadTask(options.taskDir);
  assertMainSessionOwner(task, options.mainSessionId);
  const checks = summarizeChecks(task);

  // 重复调用安全：已处于 delivered 阶段时不再重复记账，仅补完尚未完成的清理动作。
  if (task.stage === 'delivered' || task.entry.deliveredAt) {
    const cleanupOutcome = await runTerminalCleanup(options, task.workspaceMode);
    return {
      status: 'delivered',
      checks,
      delivery: task.deliveryResult ?? null,
      ...cleanupOutcome,
    };
  }

  const workspaceProvider = resolveWorkspaceProvider(task);
  const currentTree = workspaceProvider.computeTreeHash(getTaskWorkingRoot(task), task.base);
  const evaluation = evaluateTaskBaseline(task, currentTree);
  assertBaselineSatisfied(evaluation, 'technical');
  writeUsageSnapshot(task.taskDir);

  const isPushRetry = Boolean(
    task.deliveryResult?.status === 'committed_push_failed' && task.deliveryResult.commitHash,
  );
  const deliveryPolicy = resolveDeliveryPolicy(task);

  if (isPushRetry) {
    if (deliveryPolicy.requireUserApproval) {
      assertCondition(
        task.approvals.some((item) => item.kind === 'code' && item.tree === currentTree),
        'approval_missing: 请先输入 /workflow:approve 批准当前代码版本再继续推送',
      );
    }
  } else if (!evaluation.readyForDelivery) {
    updateTaskInTransaction(task.taskDir, (draft) => {
      assertMainSessionOwner(draft, options.mainSessionId);
      applyTaskStageTransition(draft, { type: 'baseline_satisfied_waiting_approval' });
    });
    return {
      status: 'awaiting_user',
      checks,
      next: '请用户查看差异、报告和 Git 状态后输入 /workflow:approve 批准当前版本。',
    };
  }

  if (
    !isPushRetry &&
    deliveryPolicy.action !== 'local_only' &&
    (!task.diffArtifacts || task.diffArtifacts.tree !== currentTree)
  ) {
    try {
      workspaceProvider.computeNetDiff(task.taskDir);
    } catch {
      // 终态摘要阶段会补充记录 diffError，不在此阻断。
    }
  }

  const delivery = executeDeliveryPolicy(loadTask(task.taskDir));
  if (delivery.status === 'committed_push_failed') {
    updateTaskInTransaction(task.taskDir, (draft) => {
      assertMainSessionOwner(draft, options.mainSessionId);
      draft.deliveryResult = delivery;
      draft.history.push({
        kind: 'delivery_push_failed',
        role: 'main',
        sessionId: options.mainSessionId,
        payload: {
          tree: currentTree,
          branch: delivery.branch,
          commitHash: delivery.commitHash,
          remoteName: delivery.remoteName,
          errorMessage: delivery.errorMessage ?? null,
        },
        createdAt: getCurrentTimestamp(),
      });
    });
    return {
      status: 'push_failed',
      checks,
      delivery,
      next: `本地提交 ${delivery.commitHash ?? ''} 已保留，推送到 ${delivery.remoteName ?? 'origin'} 失败：${delivery.errorMessage ?? '未知错误'}。修复远端配置或 Git 认证后，再次调用 workflow_finalize 即可重新推送（不会重复提交）。`,
    };
  }

  updateTaskInTransaction(task.taskDir, (draft) => {
    assertMainSessionOwner(draft, options.mainSessionId);
    draft.deliveryResult = delivery;
    if (draft.stage === 'delivered' || draft.entry.deliveredAt) {
      return;
    }
    const now = getCurrentTimestamp();
    applyTaskStageTransition(draft, { type: 'delivery_completed' });
    draft.entry.deliveredAt ??= now;
    draft.history.push({
      kind: 'task_delivered',
      role: 'main',
      sessionId: options.mainSessionId,
      payload: {
        tree: currentTree,
        deliveryStatus: delivery.status,
        commitHash: delivery.commitHash,
      },
      createdAt: now,
    });
  });

  const cleanupOutcome = await runTerminalCleanup(options, task.workspaceMode);

  return {
    status: 'delivered',
    checks,
    delivery,
    ...cleanupOutcome,
  };
}

export async function stopTask(
  options: CleanupPanesOptions & {
    mainSessionId: string;
    status: 'blocked' | 'failed' | 'cancelled';
    reason: string;
  },
): Promise<{
  status: 'blocked' | 'failed' | 'cancelled';
  usageError: string | null;
  cleanup: unknown;
  cleanupError: string | null;
  artifacts: unknown;
  artifactError: string | null;
  worktreeCleanup: WorktreeCleanupResult | null;
}> {
  assertCondition(
    ['blocked', 'failed', 'cancelled'].includes(options.status) &&
      isNonEmptyText(options.reason, 2000),
    'invalid_stop',
  );
  const task = loadTask(options.taskDir);
  assertMainSessionOwner(task, options.mainSessionId);
  const currentTree = computeTreeHash(getTaskWorkingRoot(task), task.base);
  const now = getCurrentTimestamp();

  updateTaskInTransaction(task.taskDir, (draft) => {
    assertMainSessionOwner(draft, options.mainSessionId);
    for (const run of draft.runs) {
      if (run.status === 'running') {
        run.status = 'cancelled';
        run.cancelledAt = now;
        run.tree = currentTree;
        if (existsSync(run.sessionFile)) {
          const bytes = readFileSync(run.sessionFile);
          run.sessionLength = bytes.length;
          run.sessionDigest = hashBytes(bytes);
        }
      }
    }
    if (draft.entry.operation && isDispatchPending(draft.entry.operation)) {
      draft.entry.operation.status = 'aborted_no_prompt_sent';
      draft.entry.operation.resolvedBy = 'user_confirmed';
      draft.entry.operation.resolvedAt = now;
    }
    draft.writer = null;
    applyTaskStageTransition(draft, { type: 'task_stopped', stopStatus: options.status });
    draft.entry.stopReason = options.reason.trim();
    draft.history.push({
      kind: 'task_stopped',
      role: 'main',
      sessionId: options.mainSessionId,
      payload: { status: options.status, reason: options.reason.trim() },
      createdAt: now,
    });
  });

  let usageError: string | null = null;
  try {
    writeUsageSnapshot(task.taskDir);
  } catch (error) {
    usageError = formatErrorMessage(error);
  }

  const cleanupOutcome = await runTerminalCleanup(options, task.workspaceMode);

  return {
    status: options.status,
    usageError,
    ...cleanupOutcome,
  };
}
