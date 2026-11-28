import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';

import { assertCondition, formatErrorMessage } from '#base/errors';
import { isInsideDir, workbenchRoot } from '#base/fs';
import type { Role, RunRecord, TaskSnapshot } from '#base/types';
import { isGitIgnored, isGitTracked } from '#git/client';

import {
  getTaskWorkingRoot,
  isPathInScope,
  resolvePathInsideRepo,
  resolveRealPath,
} from './paths.ts';

export const MAIN_ONLY_TOOLS = new Set([
  'workflow_dispatch',
  'workflow_rework',
  'workflow_resume',
  'workflow_nudge',
  'workflow_main_review',
  'workflow_finalize',
  'workflow_stop',
  'workflow_scope',
  'workflow_decision',
  'workflow_checkpoint',
]);

export const CHECK_ALLOWED_ROLES = new Set<Role>(['main', 'implementer', 'tester']);

const PROJECT_MEMORY_RELATIVE_PATH = '.agents/workflow/memory/project-memory.md';

const PROTECTED_TASK_FILES = new Set([
  'state.db',
  'state.db-wal',
  'state.db-shm',
  'task.json',
  '.notify',
]);

export type ToolAccessContext = {
  task: TaskSnapshot;
  role: Role;
  sessionId: string;
  sessionFile?: string | null;
  workingDirectory?: string;
  toolName: string;
  inputPath?: string;
};

export type ToolAccessDecision = {
  allowed: boolean;
  reason?: string;
  terminate?: boolean;
};

function findChildRun(task: TaskSnapshot, role: Role, sessionId: string): RunRecord | undefined {
  if (role === 'main') {
    return undefined;
  }
  const matching = task.runs.filter((item) => item.role === role && item.sessionId === sessionId);
  if (matching.length === 0) {
    return undefined;
  }
  const active = matching.find((item) => item.status === 'running');
  if (active) {
    return active;
  }
  return matching.reduce((latest, item) =>
    item.generation > latest.generation ||
    (item.generation === latest.generation && item.startedAt > latest.startedAt)
      ? item
      : latest,
  );
}

function assertSessionIntegrity(context: ToolAccessContext): void {
  const { task, role, sessionId, sessionFile } = context;
  assertCondition(!task.retiredSessions.includes(sessionId), 'session_retired');
  if (role === 'main') {
    if (task.entry.mainSessionId) {
      assertCondition(task.entry.mainSessionId === sessionId, 'task_attached_to_other_main');
    }
    return;
  }
  const run = findChildRun(task, role, sessionId);
  if (run && sessionFile) {
    assertCondition(resolve(run.sessionFile) === resolve(sessionFile), 'tool_run_session_mismatch');
  }
}

function isProtectedTaskStatePath(taskDir: string, targetPath: string): boolean {
  const realTaskDir = resolveRealPath(taskDir);
  const target = resolveRealPath(targetPath);
  if (!isInsideDir(realTaskDir, target, true)) {
    return false;
  }
  const evidenceDir = resolve(realTaskDir, 'evidence');
  if (isInsideDir(evidenceDir, target, true)) {
    return true;
  }
  for (const name of PROTECTED_TASK_FILES) {
    if (target === resolve(realTaskDir, name)) {
      return true;
    }
  }
  return false;
}

function isProjectMemoryPath(repo: string, targetPath: string): boolean {
  return (
    resolveRealPath(targetPath) === resolveRealPath(resolve(repo, PROJECT_MEMORY_RELATIVE_PATH))
  );
}

function assertProjectMemoryWritable(repo: string): void {
  const file = resolve(repo, PROJECT_MEMORY_RELATIVE_PATH);
  assertCondition(
    !lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink(),
    'project_memory_symlink',
  );
  assertCondition(!isGitTracked(repo, PROJECT_MEMORY_RELATIVE_PATH), 'project_memory_tracked');
  assertCondition(
    isGitIgnored(repo, PROJECT_MEMORY_RELATIVE_PATH),
    'project_memory_not_git_ignored',
  );
}

export function evaluateToolAccess(context: ToolAccessContext): ToolAccessDecision {
  try {
    assertSessionIntegrity(context);
  } catch (error) {
    return {
      allowed: false,
      reason: formatErrorMessage(error),
      terminate: true,
    };
  }

  const { task, role, sessionId, toolName } = context;

  // 本地个人开发场景：读文件、搜索、运行命令对所有角色全部放开。
  if (!toolName.startsWith('workflow_') && toolName !== 'write' && toolName !== 'edit') {
    return { allowed: true };
  }

  if (toolName.startsWith('workflow_')) {
    if (MAIN_ONLY_TOOLS.has(toolName) && role !== 'main') {
      return { allowed: false, reason: 'main_role_required' };
    }
    if (toolName === 'workflow_check' && !CHECK_ALLOWED_ROLES.has(role)) {
      return {
        allowed: false,
        reason: 'check_not_allowed_for_readonly_role: 审查和调研角色保持只读，不能运行固定检查命令',
      };
    }
    if (toolName === 'workflow_finish') {
      const run = findChildRun(task, role, sessionId);
      if (!run || run.status !== 'running') {
        return { allowed: false, reason: 'finish_not_bound_to_active_run' };
      }
    }
    return { allowed: true };
  }

  // 以下只对 write 和 edit 做基本的角色分工提醒与拦截。
  const rawPath = context.inputPath;
  if (!rawPath || typeof rawPath !== 'string') {
    return { allowed: false, reason: 'write_path_required' };
  }
  const workingRoot = getTaskWorkingRoot(task);
  const baseDirectory = context.workingDirectory ?? workingRoot;
  const target = resolveRealPath(resolve(baseDirectory, rawPath));

  if (isProtectedTaskStatePath(task.taskDir, target)) {
    return {
      allowed: false,
      reason: 'protected_task_path: 任务数据库、快照和证据目录由程序维护，不能直接编辑',
    };
  }
  const coreRulesDir = resolveRealPath(resolve(workbenchRoot, 'core'));
  const runtimeRulesDir = resolveRealPath(resolve(workbenchRoot, 'runtimes'));
  if (
    target !== resolveRealPath(resolve(task.repo, 'AGENTS.md')) &&
    (isInsideDir(coreRulesDir, target, true) || isInsideDir(runtimeRulesDir, target, true)) &&
    !isInsideDir(resolveRealPath(workingRoot), target, false)
  ) {
    return { allowed: false, reason: 'workflow_rules_read_only' };
  }

  const hasRunningChild = task.runs.some((item) => item.status === 'running');

  if (role === 'main') {
    const taskDir = resolveRealPath(task.taskDir);
    const mainNotes = ['plan.md', 'decisions.md', 'overview.md'].map((name) =>
      resolve(taskDir, name),
    );
    if (mainNotes.includes(target)) {
      if (hasRunningChild && target !== resolve(taskDir, 'overview.md')) {
        return { allowed: false, reason: 'finish_runs_before_plan_change' };
      }
      return { allowed: true };
    }
    const contracts = Object.values(task.agents)
      .filter((agent): agent is NonNullable<typeof agent> => Boolean(agent?.contract))
      .map((agent) => resolveRealPath(agent.contract));
    if (contracts.includes(target)) {
      if (hasRunningChild) {
        return { allowed: false, reason: 'finish_runs_before_contract_change' };
      }
      return { allowed: true };
    }
    if (isProjectMemoryPath(task.repo, target)) {
      try {
        assertProjectMemoryWritable(task.repo);
        return { allowed: true };
      } catch (error) {
        return { allowed: false, reason: formatErrorMessage(error) };
      }
    }
    if (isInsideDir(taskDir, target, true)) {
      return {
        allowed: false,
        reason:
          'task_dir_write_not_allowed: 主会话在任务目录内仅允许编辑 plan.md、decisions.md、overview.md 和角色任务单（*-contract.md）；请将返修清单或补充说明写入 plan.md 或对应任务单，不要新建其他任务文件。',
      };
    }
    return {
      allowed: false,
      reason:
        'no_write_lease: 主会话不直接改业务代码，请调用 workflow_dispatch 交给 implementer；主会话只负责编辑计划、决定、任务单和项目记忆。',
    };
  }

  const run = findChildRun(task, role, sessionId);
  if (!run || run.status !== 'running') {
    return { allowed: false, reason: 'write_run_inactive' };
  }
  if (target === resolveRealPath(run.reportPath)) {
    return { allowed: true };
  }
  if (isInsideDir(resolveRealPath(task.taskDir), target, true)) {
    return {
      allowed: false,
      reason: 'child_write_report_only: 子代理只能写本轮指定的报告文件，不能改其他任务文件',
    };
  }
  if (role !== 'implementer') {
    return {
      allowed: false,
      reason: `readonly_role_cannot_edit_code: ${role} 角色只做分析或验证，只能写自己的本轮报告`,
    };
  }
  if (
    !task.writer ||
    task.writer.role !== 'implementer' ||
    task.writer.sessionId !== sessionId ||
    task.writer.runId !== run.runId
  ) {
    return { allowed: false, reason: 'no_write_lease' };
  }
  try {
    const { relativePath } = resolvePathInsideRepo(workingRoot, target);
    if (!isPathInScope(task.allowedPaths, relativePath)) {
      return {
        allowed: false,
        reason: `path_outside_scope: ${relativePath} 不在本次允许修改的范围内（${task.allowedPaths.join('、')}）`,
      };
    }
  } catch (error) {
    return { allowed: false, reason: formatErrorMessage(error) };
  }
  return { allowed: true };
}

export function checkToolAccess(context: ToolAccessContext): ToolAccessDecision {
  return evaluateToolAccess(context);
}
