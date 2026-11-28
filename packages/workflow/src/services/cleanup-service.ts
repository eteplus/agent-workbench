import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

import { createPiHerdrRuntime } from '#adapters/pi-herdr/pi-herdr-runtime';
import type { TaskDiffResult } from '#adapters/workspace/shared-workspace-provider';
import { resolveWorkspaceProvider } from '#adapters/workspace/worktree-workspace-provider';
import { getCurrentTimestamp } from '#base/clock';
import { assertCondition, formatErrorMessage } from '#base/errors';
import { isInsideDir, writeFileAtomically } from '#base/fs';
import type {
  ArtifactCleanupState,
  ChildRole,
  CleanupPaneResult,
  TaskCleanupState,
  TaskSnapshot,
} from '#base/types';
import { checkTaskGate, isTerminalTask } from '#domain/gates';
import { getTaskWorkingRoot } from '#domain/paths';
import type { runBoundedCommand } from '#herdr/adapter';
import type { AgentRuntimePort } from '#ports/agent-runtime';
import { loadTask, updateTaskInTransaction } from '#store/sqlite-store';

import { assertMainSessionOwner } from './task-service.ts';

function measureDirectoryBytes(target: string): number {
  try {
    const info = lstatSync(target);
    if (!info.isDirectory()) {
      return info.size;
    }
    return readdirSync(target).reduce(
      (sum, name) => sum + measureDirectoryBytes(resolve(target, name)),
      0,
    );
  } catch {
    return 0;
  }
}

export type TerminalSummary = {
  taskId: string;
  status: TaskSnapshot['status'];
  delivered: boolean;
  finalTree: string;
  artifactRetention: TaskSnapshot['artifactRetention'];
  patch: { path: string; sha256: string } | null;
  diffError: string | null;
  changedFilesCount: number;
  createdAt: string;
};

export function writeTerminalSummary(taskDir: string): TerminalSummary {
  const task = loadTask(taskDir);
  const summaryPath = resolve(task.taskDir, 'evidence/terminal-summary.json');
  if (existsSync(summaryPath)) {
    return JSON.parse(readFileSync(summaryPath, 'utf8')) as TerminalSummary;
  }
  assertCondition(isTerminalTask(task), 'task_not_terminal');

  const workspaceProvider = resolveWorkspaceProvider(task);
  let diff: TaskDiffResult | null = null;
  let diffError: string | null = null;
  try {
    diff = workspaceProvider.computeNetDiff(task.taskDir);
  } catch (error) {
    diffError = formatErrorMessage(error);
  }

  const latest = loadTask(task.taskDir);
  const summary: TerminalSummary = {
    taskId: latest.id,
    status: latest.status,
    delivered: Boolean(latest.entry.deliveredAt),
    finalTree: workspaceProvider.computeTreeHash(getTaskWorkingRoot(latest), latest.base),
    artifactRetention: latest.artifactRetention,
    patch: latest.diffArtifacts
      ? { path: latest.diffArtifacts.patchPath, sha256: latest.diffArtifacts.patchSha256 }
      : null,
    diffError,
    changedFilesCount: diff?.paths.length ?? 0,
    createdAt: getCurrentTimestamp(),
  };
  writeFileAtomically(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 0o600);
  return summary;
}

export function buildArtifactCleanupPlan(taskDir: string): {
  retention: TaskSnapshot['artifactRetention'];
  delete: { path: string; bytes: number }[];
  keep: string[];
  skipped: string[];
} {
  const task = loadTask(taskDir);
  const root = task.taskDir;
  const retention = task.artifactRetention;
  const summaryPath = resolve(root, 'evidence/terminal-summary.json');
  const summary = existsSync(summaryPath)
    ? (JSON.parse(readFileSync(summaryPath, 'utf8')) as TerminalSummary)
    : null;
  const finalPatch = summary?.patch?.path ?? task.diffArtifacts?.patchPath ?? null;

  const deletion: string[] = [];
  if (retention === 'compact' && !summary?.diffError) {
    deletion.push(resolve(root, 'evidence/baseline/files'));
    const diffDir = resolve(root, 'evidence/diff');
    if (existsSync(diffDir)) {
      for (const name of readdirSync(diffDir)) {
        const filePath = resolve(diffDir, name);
        if (/^changes-[0-9a-f]{40}\.patch$/.test(name) && filePath !== finalPatch) {
          deletion.push(filePath);
        }
      }
    }
    if (task.entry.deliveredAt) {
      deletion.push(resolve(root, 'evidence/tool-results'));
    }
  }

  const existing = [...new Set(deletion)].filter(
    (item) => isInsideDir(root, item, false) && existsSync(item),
  );

  return {
    retention,
    delete: existing.map((item) => ({ path: item, bytes: measureDirectoryBytes(item) })),
    keep: [
      'state.db 与只读 task.json',
      'evidence/terminal-summary.json',
      'evidence/baseline/manifest-*.json',
      finalPatch ?? '最终差异补丁（如存在）',
      'evidence/usage-snapshot.json',
      '计划、任务单、报告和请求日志',
    ],
    skipped: [
      ...(retention === 'audit' ? ['audit 模式保留全部基线文件、历史补丁和工具日志'] : []),
      ...(summary?.diffError ? ['终态差异补丁生成失败，保留基线文件方便排障'] : []),
    ],
  };
}

export function cleanupTerminalArtifacts(taskDir: string): {
  status: 'cleaned' | 'already_cleaned';
  cleanup: ArtifactCleanupState;
} {
  const task = loadTask(taskDir);
  if (task.artifactCleanup?.completedAt) {
    return { status: 'already_cleaned', cleanup: task.artifactCleanup };
  }
  assertCondition(isTerminalTask(task), 'task_not_terminal');
  writeTerminalSummary(task.taskDir);
  const plan = buildArtifactCleanupPlan(task.taskDir);
  const deleted: string[] = [];
  const skipped = [...plan.skipped];

  for (const item of plan.delete) {
    try {
      rmSync(item.path, { recursive: true, force: true });
      deleted.push(item.path);
    } catch (error) {
      skipped.push(`删除失败 ${item.path}: ${formatErrorMessage(error)}`);
    }
  }

  const summaryPath = resolve(task.taskDir, 'evidence/terminal-summary.json');
  const cleanupState: ArtifactCleanupState = {
    retention: plan.retention,
    completedAt: getCurrentTimestamp(),
    deleted,
    skipped,
    summaryPath,
  };
  updateTaskInTransaction(task.taskDir, (draft) => {
    draft.artifactCleanup = cleanupState;
  });
  return { status: 'cleaned', cleanup: cleanupState };
}

export type CleanupPanesOptions = {
  taskDir: string;
  mainSessionId?: string;
  mainSessionFile?: string;
  mainPane?: string | null;
  managed?: boolean;
  runtime?: AgentRuntimePort;
  command?: typeof runBoundedCommand;
};

type PaneCleanupTarget = {
  role: ChildRole;
  pane: string;
  agentName?: string;
  sessionFile?: string;
};

function collectPaneCleanupTargets(task: TaskSnapshot): PaneCleanupTarget[] {
  const byPane = new Map<string, PaneCleanupTarget>();
  const alreadyClosed = new Set(
    Object.values(task.entry.panes)
      .filter((item) => item?.closed)
      .map((item) => item!.pane),
  );

  for (const run of task.runs) {
    if (!run.paneId || alreadyClosed.has(run.paneId)) {
      continue;
    }
    if (!byPane.has(run.paneId)) {
      byPane.set(run.paneId, {
        role: run.role,
        pane: run.paneId,
        agentName: run.agentName ?? task.agents[run.role]?.name,
        sessionFile: run.sessionFile,
      });
    }
  }

  for (const [roleKey, entry] of Object.entries(task.entry.panes)) {
    const role = roleKey as ChildRole;
    if (!entry || !entry.created || entry.closed) {
      continue;
    }
    if (!byPane.has(entry.pane)) {
      const latestRun = task.runs.find((item) => item.role === role);
      byPane.set(entry.pane, {
        role,
        pane: entry.pane,
        agentName: latestRun?.agentName ?? task.agents[role]?.name,
        sessionFile: latestRun?.sessionFile,
      });
    }
  }

  return [...byPane.values()];
}

export async function cleanupTaskPanes(options: CleanupPanesOptions): Promise<TaskCleanupState> {
  const task = loadTask(options.taskDir);
  if (options.mainSessionId) {
    assertMainSessionOwner(task, options.mainSessionId);
  }
  checkTaskGate(task, 'cleanup');
  if (task.entry.cleanup?.complete) {
    return task.entry.cleanup;
  }

  const targets = collectPaneCleanupTargets(task);
  if (targets.length === 0) {
    const emptyState: TaskCleanupState = {
      complete: true,
      completedAt: getCurrentTimestamp(),
      results: [],
    };
    updateTaskInTransaction(task.taskDir, (draft) => {
      draft.entry.cleanup = emptyState;
    });
    return emptyState;
  }

  const runtime =
    options.runtime ??
    createPiHerdrRuntime({
      taskDirectory: task.taskDir,
      managed: options.managed,
      command: options.command,
    });
  const results: CleanupPaneResult[] = [];
  for (const target of targets) {
    if (target.pane === options.mainPane) {
      results.push({
        role: target.role,
        pane: target.pane,
        status: 'unverified',
        reason: 'matches_main_pane',
      });
      continue;
    }
    if (
      target.sessionFile &&
      options.mainSessionFile &&
      target.sessionFile === options.mainSessionFile
    ) {
      results.push({
        role: target.role,
        pane: target.pane,
        status: 'unverified',
        reason: 'matches_main_session_file',
      });
      continue;
    }
    try {
      const outcome = await runtime.closePaneIfUnused({
        paneId: target.pane,
        expectedAgentName: target.agentName,
        expectedSessionFile: target.sessionFile,
        mainPaneId: options.mainPane,
        allowEmptyOrphan: !target.sessionFile,
      });
      if (outcome === 'closed') {
        updateTaskInTransaction(task.taskDir, (draft) => {
          if (draft.entry.panes[target.role]?.pane === target.pane) {
            draft.entry.panes[target.role]!.closed = true;
          }
        });
        results.push({ role: target.role, pane: target.pane, status: 'closed' });
      } else {
        results.push({
          role: target.role,
          pane: target.pane,
          status: 'unverified',
          reason: 'ownership_unverified_not_closed',
        });
      }
    } catch (error) {
      results.push({
        role: target.role,
        pane: target.pane,
        status: 'error',
        reason: formatErrorMessage(error),
      });
    }
  }

  const cleanupState: TaskCleanupState = {
    complete: results.every((item) => item.status === 'closed'),
    completedAt: getCurrentTimestamp(),
    results,
  };
  updateTaskInTransaction(task.taskDir, (draft) => {
    draft.entry.cleanup = cleanupState;
  });
  return cleanupState;
}
