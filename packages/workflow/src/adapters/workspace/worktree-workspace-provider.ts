import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { assertCondition } from '#base/errors';
import type { GitState, TaskSnapshot, WorktreeCleanupResult } from '#base/types';
import { computeTreeHash, readGitState, runGitSafe } from '#git/client';
import type { WorkspacePort } from '#ports/workspace';

import {
  generateTaskDiff,
  readInitialSnapshot,
  sharedWorkspaceProvider,
} from './shared-workspace-provider.ts';

export function getWorktreePathForTask(repositoryRoot: string, taskId: string): string {
  return resolve(repositoryRoot, '.agents/workflow/worktrees', taskId);
}

export function getWorktreeBranchForTask(taskId: string): string {
  return `workflow/${taskId}`;
}

export function createTaskWorktree(input: {
  repositoryRoot: string;
  taskId: string;
  baseCommit: string;
}): {
  worktreePath: string;
  worktreeBranch: string;
  gitStart: GitState;
} {
  const worktreePath = getWorktreePathForTask(input.repositoryRoot, input.taskId);
  const worktreeBranch = getWorktreeBranchForTask(input.taskId);
  mkdirSync(dirname(worktreePath), { recursive: true, mode: 0o700 });

  const result = runGitSafe(input.repositoryRoot, [
    'worktree',
    'add',
    '-b',
    worktreeBranch,
    worktreePath,
    input.baseCommit,
  ]);
  assertCondition(
    result.status === 0,
    `worktree_creation_failed: ${result.stderr.trim() || result.stdout.trim() || 'git worktree add 失败'}`,
  );

  const realWorktreePath = realpathSync(worktreePath);
  const gitStart = readGitState(realWorktreePath);
  return {
    worktreePath: realWorktreePath,
    worktreeBranch,
    gitStart,
  };
}

export function cleanupTaskWorktree(task: TaskSnapshot): WorktreeCleanupResult {
  if (!task.worktreePath) {
    return {
      removed: false,
      preservedReason: 'not_worktree_mode',
      worktreePath: '',
      worktreeBranch: task.worktreeBranch ?? null,
    };
  }

  if (!existsSync(task.worktreePath)) {
    runGitSafe(task.repo, ['worktree', 'prune']);
    return {
      removed: true,
      preservedReason: null,
      worktreePath: task.worktreePath,
      worktreeBranch: task.worktreeBranch ?? null,
    };
  }

  const statusResult = runGitSafe(task.worktreePath, [
    '--no-optional-locks',
    'status',
    '--porcelain=v1',
    '-z',
    '-uall',
  ]);
  if (statusResult.status !== 0) {
    return {
      removed: false,
      preservedReason: `worktree_status_failed: ${statusResult.stderr.trim()}`,
      worktreePath: task.worktreePath,
      worktreeBranch: task.worktreeBranch ?? null,
    };
  }

  if (statusResult.stdout.length > 0) {
    return {
      removed: false,
      preservedReason: 'dirty_uncommitted_changes',
      worktreePath: task.worktreePath,
      worktreeBranch: task.worktreeBranch ?? null,
    };
  }

  const removeResult = runGitSafe(task.repo, ['worktree', 'remove', task.worktreePath]);
  if (removeResult.status !== 0) {
    return {
      removed: false,
      preservedReason: `worktree_remove_failed: ${removeResult.stderr.trim()}`,
      worktreePath: task.worktreePath,
      worktreeBranch: task.worktreeBranch ?? null,
    };
  }

  return {
    removed: true,
    preservedReason: null,
    worktreePath: task.worktreePath,
    worktreeBranch: task.worktreeBranch ?? null,
  };
}

export const worktreeWorkspaceProvider: WorkspacePort = {
  mode: 'worktree',
  computeTreeHash,
  computeNetDiff: generateTaskDiff,
  readBaselineFile: readInitialSnapshot,
};

export function resolveWorkspaceProvider(task: Pick<TaskSnapshot, 'workspaceMode'>): WorkspacePort {
  return task.workspaceMode === 'worktree' ? worktreeWorkspaceProvider : sharedWorkspaceProvider;
}
