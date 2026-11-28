import {
  assertCondition,
  findProjectRoot,
  formatErrorMessage,
  guessModelFamily,
  loadProjectProfile,
  loadTask,
  readProjectProfileRaw,
  saveProjectProfile,
  validateProjectProfile,
  type AgentProfile,
  type ProjectProfile,
} from '@agent-workbench/workflow';

import type { ExtensionRuntime, PiContext } from './extension-state.ts';

export function createProjectSetup(runtime: ExtensionRuntime) {
  async function ensureProfile(context: PiContext, edit = false): Promise<ProjectProfile> {
    assertCondition(context.hasUI, 'workflow_setup_requires_interactive_ui');
    const repo = findProjectRoot(context.cwd);
    const originalRaw = readProjectProfileRaw(repo);
    const existingProfile = originalRaw !== null ? loadProjectProfile(repo) : null;

    if (existingProfile && !edit) {
      return existingProfile;
    }

    assertCondition(
      !runtime.config ||
        !loadTask(runtime.config.taskDir).runs.some((run) => run.status === 'running'),
      'finish_runs_before_project_setup',
    );

    let draftProfile: ProjectProfile;
    if (existingProfile) {
      draftProfile = existingProfile;
    } else {
      const models = context.modelRegistry?.getAvailable() ?? [];
      assertCondition(models.length > 0, 'no_available_models');
      const agents: Partial<Record<'implementer' | 'reviewer', AgentProfile>> = {};
      for (const role of ['implementer', 'reviewer'] as const) {
        const selected = await context.ui.select(
          `为本项目选择${role === 'implementer' ? '实施（implementer）' : '独立审查（reviewer）'}模型`,
          models.map((item) => `${item.provider}/${item.id}`),
        );
        const picked = models.find((item) => `${item.provider}/${item.id}` === selected);
        assertCondition(picked, 'setup_cancelled');
        const suggested = guessModelFamily(picked.provider, picked.id);
        const familyInput = await context.ui.input(
          `${role} 模型家族${suggested ? `（建议 ${suggested}，回车采用）` : '（请手动填写）'}`,
          suggested,
        );
        assertCondition(familyInput !== undefined, 'setup_cancelled');
        const family = familyInput.trim() || suggested;
        const expected = await context.ui.input(
          `${role} 可选 expectedResponseModel（锁定具体响应模型名，直接回车表示不锁定）`,
        );
        assertCondition(expected !== undefined, 'setup_cancelled');
        agents[role] = {
          provider: picked.provider,
          model: picked.id,
          thinking: runtime.pi.getThinkingLevel?.() ?? 'medium',
          family,
          ...(expected.trim() ? { expectedResponseModel: expected.trim() } : {}),
        };
      }
      const workspaceSelection = await context.ui.select('选择任务工作区隔离方式', [
        'shared（直接在当前仓库共享工作区运行）',
        'worktree（每个任务自动创建独立分支与 git worktree，隔离本地未提交草稿）',
      ]);
      assertCondition(workspaceSelection, 'setup_cancelled');
      const workspaceMode = workspaceSelection.startsWith('worktree') ? 'worktree' : 'shared';

      draftProfile = {
        flowTemplate: 'code-review',
        workspaceMode,
        allowedPaths: [],
        checks: {},
        constraints: ['未经你明确授权，不提交、不推送、不向外部系统发布内容'],
        artifactRetention: 'compact',
        agents: {
          implementer: agents.implementer!,
          reviewer: agents.reviewer!,
        },
        policy: {
          maxReworks: 2,
          requireCrossFamilyReview: false,
          delivery: {
            action: 'local_only',
            requireUserApproval: true,
            protectedBranches: ['main', 'master'],
          },
        },
      };
    }

    let source = JSON.stringify(draftProfile, null, 2);
    let validated!: ProjectProfile;
    for (;;) {
      const edited = await context.ui.editor(
        '编辑项目工作流配置（不能写注释）：workspaceMode 支持 shared / worktree；allowedPaths 留空 [] 表示仓库内普通业务文件；checks 留空 {} 表示跳过固定检查；policy.verificationBaseline 可配置交付前必检项；policy.delivery 可配置 local_only / git_commit / git_push。',
        source,
      );
      assertCondition(edited !== undefined, 'setup_cancelled');
      try {
        let parsed: unknown;
        try {
          parsed = JSON.parse(edited);
        } catch {
          throw new Error('project_profile_invalid: JSON 格式有误，请检查引号和逗号，不要写注释');
        }
        validated = validateProjectProfile(parsed);
        break;
      } catch (error) {
        const message = formatErrorMessage(error);
        context.ui.notify(`配置未保存：${message}`, 'error');
        if (!(await context.ui.confirm('返回继续编辑配置？', message))) {
          throw error;
        }
        source = edited;
      }
    }

    assertCondition(
      await context.ui.confirm('保存本项目工作流配置', JSON.stringify(validated, null, 2)),
      'user_declined',
    );
    return saveProjectProfile(repo, validated, originalRaw);
  }

  return { ensureProfile };
}

export function registerProjectSetup(runtime: ExtensionRuntime): void {
  runtime.pi.registerCommand('workflow:setup', {
    description: '配置本项目的角色模型偏好、固定检查命令和默认允许范围',
    handler: async (_args, rawContext) => {
      const context = rawContext as unknown as PiContext;
      await runtime.operations.ensureProfile(context, true);
      context.ui.notify('项目配置已保存，输入 /workflow <任务目标> 即可开始。', 'info');
    },
  });
}
