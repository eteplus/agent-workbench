import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

import { isInsideDir, workbenchRoot } from '#base/fs';
import type { Role } from '#base/types';
import { formatScopeDescription, getTaskWorkingRoot } from '#domain/paths';
import { describeFlowTemplate, summarizeChecks } from '#domain/profile';
import { resolveDeliveryPolicy } from '#domain/verification-baseline';
import { deriveWorkflowState } from '#domain/workflow-state';
import { computeTreeHash } from '#git/client';
import { loadTask } from '#store/sqlite-store';

export function listTrustedRuleFiles(repo: string): string[] {
  const relativePaths = [
    'core/workflow.md',
    'core/task-contract.md',
    'core/permissions.md',
    'core/acceptance.md',
    'core/task-classification.md',
    'core/model-routing.md',
    'core/project-memory.md',
    'core/references/developer-review.md',
    'core/references/recovery.md',
    'runtimes/README.md',
    'README.md',
    'core/README.md',
    'runtimes/pi/adapter.md',
  ];
  const realRoot = realpathSync(workbenchRoot);
  const candidates = [
    ...relativePaths.map((relativePath) => resolve(workbenchRoot, relativePath)),
    resolve(repo, 'AGENTS.md'),
  ];
  return candidates.filter((filePath) => {
    if (!existsSync(filePath) || lstatSync(filePath).isSymbolicLink()) {
      return false;
    }
    const real = realpathSync(filePath);
    return isInsideDir(realRoot, real, false) || filePath === resolve(repo, 'AGENTS.md');
  });
}

export function buildEntryContextJson(
  taskDir: string,
  role: Role = 'main',
  mode: 'full' | 'delta' = 'full',
): string {
  const task = loadTask(taskDir);
  const workingRoot = getTaskWorkingRoot(task);
  const currentTree = computeTreeHash(workingRoot, task.base);
  const derived = deriveWorkflowState(task, { currentTree });

  if (mode === 'delta') {
    const latestRun = task.runs.at(-1);
    return JSON.stringify({
      mode: 'delta',
      task: task.id,
      role,
      tree: currentTree,
      phase: derived.phase,
      next: derived.nextHint,
      writer: task.writer,
      approvalsCount: task.approvals.length,
      pendingDecisions: task.decisions
        .filter((item) => item.status === 'proposed' || item.status === 'rejected')
        .map((item) => item.id),
      latestRun: latestRun
        ? {
            role: latestRun.role,
            runId: latestRun.runId,
            status: latestRun.status,
            verdict: latestRun.verdict ?? null,
            report: latestRun.reportPath,
          }
        : null,
    });
  }

  const instructions =
    role === 'main'
      ? '先按需核对规则和计划。需要改代码时调用 workflow_dispatch 派 implementer；完成后调用 workflow_diff 查看实际改动，小改动可用 workflow_main_review，高风险或开启跨家族审查时派独立 reviewer。审查要求返修时调用 workflow_rework，实施中断时调用 workflow_resume。派发成功后简短告知用户并结束当前回复，不要继续调用工具。最后按项目交付策略完成批准与 workflow_finalize 交付。'
      : '只执行当前 Run ID 对应的任务单，写完报告后调用 workflow_finish（系统会自动保存允许范围内的本次改动记录）。reviewer 无法确认代码时填 status=blocked、verdict=human。禁止暂存、提交或切分支。workflow_finish 成功后立即结束本轮回复，不再调用工具。';

  return JSON.stringify({
    task: task.id,
    taskDir: task.taskDir,
    workspaceMode: task.workspaceMode ?? 'shared',
    workingRoot,
    worktreeBranch: task.worktreeBranch ?? null,
    goal: task.goal,
    role,
    base: task.base,
    tree: currentTree,
    phase: derived.phase,
    next: derived.nextHint,
    scope: task.allowedPaths,
    scopeDescription: formatScopeDescription(task.allowedPaths),
    deliveryPolicy: resolveDeliveryPolicy(task),
    constraints: task.constraints,
    decisions: task.decisions,
    approvals: task.approvals.map((item) => ({
      kind: item.kind,
      tree: item.tree ?? null,
      runId: item.runId ?? null,
    })),
    runs: task.runs.map((run) => ({
      role: run.role,
      runId: run.runId,
      status: run.status,
      verdict: run.verdict ?? null,
      report: run.reportPath,
    })),
    writer: task.writer,
    plan: resolve(task.taskDir, 'plan.md'),
    checks: task.checks,
    checkSummary: summarizeChecks(task),
    flow: describeFlowTemplate(task.flowTemplate),
    rules: listTrustedRuleFiles(task.repo),
    executionNote:
      '本地开发模式下，读文件、搜索和 bash/codemode 对所有角色开放；仅对 write/edit 按角色分工做防呆提醒（主会话不直接改业务代码、子代理只写各自授权路径与本轮报告）。固定检查通过 workflow_check 记录。',
    instructions,
  });
}
