import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

import { assertCondition, formatErrorMessage } from '#base/errors';
import { isPlainObject } from '#base/guards';
import { getActiveCheckAttempt, isDispatchPending, isTerminalTask } from '#domain/gates';
import { formatScopeDescription } from '#domain/paths';
import { summarizeChecks } from '#domain/profile';
import { findProjectRoot, isGitIgnored } from '#git/client';
import { runBoundedCommand } from '#herdr/adapter';
import { getProjectProfilePath, loadProjectProfile } from '#store/project-profile';
import { loadTask } from '#store/sqlite-store';

import { buildTaskPanel } from './panel.ts';

function canonicalPath(path: string): string {
  try {
    return realpathSync(resolve(path));
  } catch {
    return resolve(path);
  }
}

export type RegisteredCommandInfo = {
  name: string;
  source?: string;
  sourceInfo?: { path?: string };
};

export type RuntimeMetric = {
  at: string;
  kind: 'sync' | 'refreshUI';
  durationMs: number;
  error?: string;
  cached?: boolean;
};

export function findWorkflowCommandConflicts(
  commands: readonly RegisteredCommandInfo[],
  extensionPath: string,
): {
  blocking: { name: string; source?: string; path?: string }[];
  warnings: { name: string; source?: string; path?: string }[];
} {
  const own = canonicalPath(extensionPath);
  const blocking: { name: string; source?: string; path?: string }[] = [];
  const warnings: { name: string; source?: string; path?: string }[] = [];
  for (const item of commands) {
    if (item.name !== 'workflow' && !item.name.startsWith('workflow:')) {
      continue;
    }
    const path = item.sourceInfo?.path;
    if (item.source === 'extension' && path && canonicalPath(path) === own) {
      continue;
    }
    const detail = { name: item.name, source: item.source, path };
    if (item.source === 'extension') {
      blocking.push(detail);
    } else {
      warnings.push(detail);
    }
  }
  return { blocking, warnings };
}

export type DoctorCheckEntry = {
  name: string;
  status: 'ok' | 'warning' | 'error' | 'unknown';
  detail: unknown;
};

export type DoctorOptions = {
  cwd: string;
  agentDir?: string;
  taskDir?: string;
  extensionPath?: string;
  runtime?: {
    commands?: readonly RegisteredCommandInfo[];
    metrics?: readonly RuntimeMetric[];
  };
};

export async function runDoctor(options: DoctorOptions): Promise<{
  readOnly: true;
  checks: DoctorCheckEntry[];
  note: string;
}> {
  const agentDir =
    options.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? resolve(homedir(), '.pi/agent');
  const checks: DoctorCheckEntry[] = [];

  function add(name: string, status: DoctorCheckEntry['status'], detail: unknown): void {
    checks.push({ name, status, detail });
  }

  async function attempt(name: string, fn: () => unknown): Promise<void> {
    try {
      await fn();
    } catch (error) {
      add(name, 'error', formatErrorMessage(error));
    }
  }

  if (options.runtime?.commands && options.extensionPath) {
    const conflicts = findWorkflowCommandConflicts(options.runtime.commands, options.extensionPath);
    let conflictStatus: DoctorCheckEntry['status'] = 'ok';
    if (conflicts.blocking.length > 0) {
      conflictStatus = 'error';
    } else if (conflicts.warnings.length > 0) {
      conflictStatus = 'warning';
    }
    add(
      '命令冲突',
      conflictStatus,
      conflicts.blocking.length > 0 || conflicts.warnings.length > 0
        ? conflicts
        : '未发现其他扩展注册同名 /workflow 命令',
    );
  }

  await attempt('Pi 配置', () => {
    const settingsFile = resolve(agentDir, 'settings.json');
    assertCondition(
      !lstatSync(settingsFile, { throwIfNoEntry: false })?.isSymbolicLink(),
      'settings_symlink_forbidden',
    );
    const parsed: unknown = existsSync(settingsFile)
      ? JSON.parse(readFileSync(settingsFile, 'utf8').replace(/^\uFEFF/, '') || '{}')
      : {};
    const settings = isPlainObject(parsed) ? parsed : {};
    const promptPath = resolve(agentDir, 'prompts/workflow.md');
    const promptDirs = Array.isArray(settings.prompts)
      ? settings.prompts
          .filter((item): item is string => typeof item === 'string')
          .map((item) => resolve(agentDir, item.replace(/^~\//, `${homedir()}/`)))
      : [];
    const hasPromptConflict = [promptPath, ...promptDirs].some(
      (candidate) =>
        existsSync(candidate) &&
        (candidate.endsWith('/workflow.md') || existsSync(resolve(candidate, 'workflow.md'))),
    );
    add(
      '同名提示词',
      hasPromptConflict ? 'warning' : 'ok',
      hasPromptConflict
        ? '检测到同名的 workflow.md 提示词，同时加载时以扩展命令为准'
        : '未发现同名提示词文件',
    );
  });

  let repo: string | undefined;
  await attempt('当前项目', () => {
    repo = findProjectRoot(options.cwd);
    add('Git 仓库', 'ok', repo);
    const ignored = isGitIgnored(repo, '.agents/workflow/project.json');
    add(
      '工作流目录忽略',
      ignored ? 'ok' : 'error',
      ignored
        ? '.agents/workflow/ 已被 Git 忽略'
        : '请先在 .gitignore 里忽略 .agents/workflow/，诊断工具不会自动修改',
    );
    const profile = loadProjectProfile(repo);
    if (!profile) {
      add('项目配置', 'unknown', '尚未配置项目，请运行 /workflow:setup');
    } else {
      add('项目配置', 'ok', {
        file: getProjectProfilePath(repo),
        workspaceMode: profile.workspaceMode ?? 'shared',
        scope: formatScopeDescription(profile.allowedPaths),
        requireCrossFamilyReview: Boolean(profile.policy.requireCrossFamilyReview),
        delivery: profile.policy.delivery ?? { action: 'local_only', requireUserApproval: true },
        agents: Object.fromEntries(
          Object.entries(profile.agents).map(([role, cfg]) => [
            role,
            {
              model: `${cfg.provider}/${cfg.model}`,
              thinking: cfg.thinking,
              family: cfg.family,
              expectedResponseModel: cfg.expectedResponseModel ?? null,
            },
          ]),
        ),
      });
      const fixed = summarizeChecks({ checks: profile.checks });
      add('固定检查', fixed.status === 'skipped' ? 'warning' : 'ok', fixed.message);
    }
  });

  await attempt('Herdr', async () => {
    const result = await runBoundedCommand('herdr', ['--version'], {
      cwd: options.cwd,
      timeout: 2000,
      grace: 100,
      maxBytes: 8192,
    });
    add(
      'Herdr',
      result.status === 0 ? 'ok' : 'error',
      result.status === 0 ? result.stdout.trim().slice(0, 200) : '未检测到可用的 Herdr 命令',
    );
  });

  if (options.taskDir) {
    await attempt('当前任务', () => {
      assertCondition(repo, 'workflow_requires_git_project');
      const task = loadTask(options.taskDir!);
      assertCondition(task.repo === repo, 'workflow_binding_project_mismatch');
      add('当前任务', 'ok', buildTaskPanel(task));
      const activeCheck = getActiveCheckAttempt(task);
      add(
        '固定检查状态',
        activeCheck ? 'error' : 'ok',
        activeCheck
          ? `检查 ${activeCheck.checkName} 仍处于活动或待核实状态（主进程 ${activeCheck.ownerPid}，进程组 ${activeCheck.processGroupId ?? '未知'}）`
          : '没有卡住的固定检查',
      );
      if (task.entry.operation && isDispatchPending(task.entry.operation)) {
        add('派发状态', 'warning', {
          operation: task.entry.operation,
          next: '上一次派发状态未确认，请在主会话输入 /workflow 核对或解除，不要重复派发',
        });
      }
      if (task.workspaceMode === 'worktree') {
        const worktreeExists = Boolean(task.worktreePath && existsSync(task.worktreePath));
        const worktreeIgnored = repo
          ? isGitIgnored(repo, `.agents/workflow/worktrees/${task.id}/.keep`)
          : false;
        const brokenActiveWorktree = !isTerminalTask(task) && (!worktreeExists || !worktreeIgnored);
        add('Worktree 状态', brokenActiveWorktree ? 'error' : 'ok', {
          worktreePath: task.worktreePath ?? null,
          worktreeBranch: task.worktreeBranch ?? null,
          exists: worktreeExists,
          gitIgnored: worktreeIgnored,
        });
      }
      if (task.deliveryResult?.status === 'committed_push_failed') {
        add('交付推送', 'warning', {
          commitHash: task.deliveryResult.commitHash,
          branch: task.deliveryResult.branch,
          remoteName: task.deliveryResult.remoteName,
          errorMessage: task.deliveryResult.errorMessage ?? null,
          next: '修复远端配置或 Git 认证后，再次调用 workflow_finalize 重新推送（不会重复提交）',
        });
      }
    });
  }

  const metrics = options.runtime?.metrics;
  if (metrics && metrics.length > 0) {
    function summarize(items: readonly RuntimeMetric[]) {
      return {
        count: items.length,
        cached: items.filter((item) => item.cached).length,
        averageMs: items.length
          ? Math.round(items.reduce((sum, item) => sum + item.durationMs, 0) / items.length)
          : 0,
        maxMs: Math.round(Math.max(0, ...items.map((item) => item.durationMs))),
      };
    }
    add('同步耗时', 'ok', {
      sync: summarize(metrics.filter((item) => item.kind === 'sync')),
      refreshUI: summarize(metrics.filter((item) => item.kind === 'refreshUI')),
    });
  }

  return {
    readOnly: true,
    checks,
    note: '只读诊断，不修改任何文件，也不会自动派发或修复状态。',
  };
}
