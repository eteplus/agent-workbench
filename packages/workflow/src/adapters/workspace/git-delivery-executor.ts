import { getCurrentTimestamp } from '#base/clock';
import { assertCondition, WorkflowError } from '#base/errors';
import type { DeliveryExecutionResult, TaskSnapshot } from '#base/types';
import { evaluateTaskBaseline } from '#domain/gates';
import { listChangedPathsInScope } from '#domain/implementation-evidence';
import { getTaskWorkingRoot } from '#domain/paths';
import { assertBaselineSatisfied, resolveDeliveryPolicy } from '#domain/verification-baseline';
import {
  computeTreeHash,
  readGitState,
  runGit,
  runGitSafe,
  splitNullSeparatedPaths,
} from '#git/client';

import { validateBaseline } from './shared-workspace-provider.ts';

export function renderCommitMessage(
  template: string | undefined,
  task: Pick<TaskSnapshot, 'id' | 'goal'>,
  branch: string | null,
): string {
  const singleLineGoal = task.goal.replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!template) {
    return `workflow(${task.id}): ${singleLineGoal}`;
  }
  return template
    .replaceAll('{taskId}', task.id)
    .replaceAll('{goal}', singleLineGoal)
    .replaceAll('{branch}', branch ?? 'detached');
}

export function executeDeliveryPolicy(task: TaskSnapshot): DeliveryExecutionResult {
  const policy = resolveDeliveryPolicy(task);
  const now = getCurrentTimestamp();

  if (policy.action === 'local_only') {
    return {
      action: 'local_only',
      status: 'skipped_local_only',
      branch: null,
      commitHash: null,
      committedPaths: [],
      remoteName: null,
      executedAt: now,
    };
  }

  const workingRoot = getTaskWorkingRoot(task);
  const currentTree = computeTreeHash(workingRoot, task.base);
  const evaluation = evaluateTaskBaseline(task, currentTree);
  assertBaselineSatisfied(evaluation, 'technical');

  const remoteName = policy.remoteName ?? 'origin';

  // 幂等重试推送：上次已成功创建本地 commit 但推送失败时，直接复用已有 commitHash 重试 push。
  // 此时 HEAD 已被该本地提交前移，因此不能复用检查 approval.gitState.head === currentHead 的 final 门控，
  // 仅校验当前 tree 仍有对应批准记录即可。
  if (task.deliveryResult?.status === 'committed_push_failed' && task.deliveryResult.commitHash) {
    if (policy.requireUserApproval) {
      assertCondition(
        task.approvals.some((item) => item.kind === 'code' && item.tree === currentTree),
        'approval_missing: 请先输入 /workflow:approve 批准当前代码版本再继续推送',
      );
    }
    const previous = task.deliveryResult;
    const liveState = readGitState(workingRoot);
    assertCondition(
      liveState.head === previous.commitHash,
      `delivery_retry_head_mismatch: 当前提交 ${liveState.head} 与待重推提交 ${previous.commitHash} 不一致`,
    );
    const branch = liveState.branch;
    assertCondition(
      branch !== null && branch.length > 0,
      'delivery_detached_head_cannot_push: 当前不在任何分支上（detached HEAD），无法推送',
    );
    assertCondition(
      !policy.protectedBranches.includes(branch),
      `delivery_protected_branch: 分支 ${branch} 受保护，禁止自动推送`,
    );
    const retryPush = runGitSafe(workingRoot, ['push', remoteName, `HEAD:${branch}`]);
    if (retryPush.status === 0) {
      return {
        ...previous,
        status: 'pushed',
        branch,
        remoteName,
        executedAt: now,
        errorMessage: null,
      };
    }
    return {
      ...previous,
      branch,
      remoteName,
      executedAt: now,
      errorMessage: retryPush.stderr.trim() || retryPush.stdout.trim() || 'git push failed',
    };
  }

  if (policy.requireUserApproval) {
    assertBaselineSatisfied(evaluation, 'final');
  }

  const gitState = readGitState(workingRoot);
  const branch = gitState.branch;
  if (policy.action === 'git_push') {
    assertCondition(
      branch !== null && branch.length > 0,
      'delivery_detached_head_cannot_push: 当前不在任何分支上（detached HEAD），无法推送',
    );
    assertCondition(
      !policy.protectedBranches.includes(branch),
      `delivery_protected_branch: 分支 ${branch} 受保护，禁止自动推送`,
    );
  }

  const manifest = validateBaseline(task, { requireBlobs: false });
  const changedMap = listChangedPathsInScope(workingRoot, task.base, task.allowedPaths, manifest);
  const committedPaths = [...changedMap.keys()].sort();

  const stagedPaths = splitNullSeparatedPaths(
    runGit(workingRoot, ['diff', '--cached', '--name-only', '--no-renames', '-z']),
  );
  const changedSet = new Set(committedPaths);
  const unrelatedStaged = stagedPaths.filter((item) => !changedSet.has(item));
  if (unrelatedStaged.length > 0) {
    throw new WorkflowError(
      'delivery_staged_conflict',
      `暂存区存在本次任务改动范围之外的文件（${unrelatedStaged.join('、')}），已中止自动提交。`,
      { details: { unrelatedStaged } },
    );
  }

  if (task.workspaceMode !== 'worktree') {
    const overlappingPaths = committedPaths.filter((item) => Object.hasOwn(manifest.paths, item));
    if (overlappingPaths.length > 0) {
      throw new WorkflowError(
        'delivery_baseline_dirty_overlap',
        `共享工作区下本次改动与任务开始前的本地未提交修改重叠（${overlappingPaths.join('、')}），已拒绝自动提交以避免夹带原有草稿。`,
        { details: { overlappingPaths } },
      );
    }
  }

  let commitHash = gitState.head;
  if (committedPaths.length > 0) {
    runGit(workingRoot, ['add', '-A', '--', ...committedPaths]);
    const message = renderCommitMessage(policy.commitMessageTemplate, task, branch);
    runGit(workingRoot, ['commit', '-m', message]);
    commitHash = runGit(workingRoot, ['rev-parse', '--verify', 'HEAD']).toString('utf8').trim();
  }

  if (policy.action === 'git_commit') {
    return {
      action: 'git_commit',
      status: 'committed',
      branch,
      commitHash,
      committedPaths,
      remoteName: null,
      executedAt: now,
    };
  }

  const pushResult = runGitSafe(workingRoot, ['push', remoteName, `HEAD:${branch}`]);
  if (pushResult.status === 0) {
    return {
      action: 'git_push',
      status: 'pushed',
      branch,
      commitHash,
      committedPaths,
      remoteName,
      executedAt: now,
      errorMessage: null,
    };
  }

  return {
    action: 'git_push',
    status: 'committed_push_failed',
    branch,
    commitHash,
    committedPaths,
    remoteName,
    executedAt: now,
    errorMessage: pushResult.stderr.trim() || pushResult.stdout.trim() || 'git push failed',
  };
}
