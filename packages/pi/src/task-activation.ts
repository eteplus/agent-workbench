import {
  assertCondition,
  createTask,
  findProjectRoot,
  findWorkflowCommandConflicts,
  formatScopeDescription,
  formatTaskGoalPreview,
  formatTaskTitle,
  isDispatchPending,
  isTerminalTask,
  listExistingChangesInScope,
  listProjectTasks,
  loadTask,
  parseTaskGoal,
  readProjectProfileRaw,
  renderTaskStatusReport,
  validateProjectProfile,
  type RegisteredCommandInfo,
} from '@agent-workbench/workflow';

import type { ExtensionRuntime, PiContext } from './extension-state.ts';

export function registerTaskActivation(runtime: ExtensionRuntime): void {
  function sendKickoffIfNeeded(context: PiContext, isResume: boolean): void {
    if (!runtime.config) {
      return;
    }
    const task = loadTask(runtime.config.taskDir);
    const activationId = runtime.config.activationId ?? 'initial';
    if (
      isTerminalTask(task) ||
      task.runs.some((run) => run.status === 'running') ||
      context.hasPendingMessages?.()
    ) {
      return;
    }
    const history =
      context.sessionManager.getBranch?.() ?? context.sessionManager.getEntries?.() ?? [];
    const alreadySent = history.some(
      (item) =>
        item.type === 'custom' &&
        item.customType === 'workflow-start' &&
        item.data?.taskId === task.id &&
        item.data?.activationId === activationId,
    );
    if (alreadySent) {
      return;
    }
    const goalPreview = formatTaskGoalPreview(task.goal, { maxLength: 600, maxLines: 8 });
    const kickoffMessage = isResume
      ? `继续当前任务：${goalPreview}\n\n你是该任务的主会话，请先核对已有计划、当前阶段和最新执行结果，再决定下一步动作。需要修改代码时调用 workflow_dispatch 派给 implementer，不要自己直接修改业务文件。`
      : `开始新任务：${goalPreview}\n\n你是该任务的主会话，请先核对项目规范、需求目标和验收标准，制定计划后再调用 workflow_dispatch 派给 implementer，不要自己直接修改业务文件。`;
    runtime.pi.sendUserMessage(kickoffMessage, { deliverAs: 'followUp' });
    runtime.pi.appendEntry('workflow-start', {
      taskId: task.id,
      activationId,
      sentAt: new Date().toISOString(),
    });
  }

  runtime.pi.registerCommand('workflow', {
    description: '在当前会话开始新任务、接续已有任务或打开操作菜单',
    handler: async (args, rawContext) => {
      const context = rawContext as unknown as PiContext;
      assertCondition(context.hasUI, 'workflow_requires_interactive_ui');
      const repo = findProjectRoot(context.cwd);

      if (!runtime.config && readProjectProfileRaw(repo) === null) {
        context.ui.notify('当前项目尚未配置工作流，请先运行 /workflow:setup。', 'info');
        return;
      }

      let targetGoal = args.trim();
      if (!targetGoal) {
        const picked = await runtime.operations.openMenu(context);
        if (!picked?.trim()) {
          return;
        }
        targetGoal = picked.trim();
      }

      if (runtime.activating) {
        context.ui.notify('任务正在准备中，请稍候。', 'info');
        return;
      }

      runtime.activating = true;
      try {
        await context.waitForIdle?.();
        const commands = (runtime.pi.getCommands?.() ?? []) as unknown as RegisteredCommandInfo[];
        const blockingConflicts = findWorkflowCommandConflicts(
          commands,
          runtime.extensionPath,
        ).blocking;
        assertCondition(
          blockingConflicts.length === 0,
          'workflow_command_conflict: 检测到其他扩展也注册了 /workflow，请先运行 /workflow:doctor 排查并保留一个入口',
        );
        assertCondition(
          context.isProjectTrusted?.() !== false,
          'workflow_requires_explicit_pi_project_trust',
        );
        assertCondition(process.env.HERDR_ENV === '1', 'workflow_requires_herdr_managed_pane');

        if (runtime.config) {
          const currentTask = loadTask(runtime.config.taskDir);
          assertCondition(
            runtime.config.role === 'main' && currentTask.repo === repo,
            'workflow_bound_to_other_role_or_project',
          );
          if (targetGoal !== currentTask.goal && targetGoal !== currentTask.id) {
            assertCondition(isTerminalTask(currentTask), 'one_task_per_session_leave_first');
            assertCondition(
              !currentTask.runs.some((run) => run.status === 'running') &&
                !isDispatchPending(currentTask.entry.operation),
              'stop_or_resolve_runs_before_leave',
            );
            assertCondition(
              !Object.values(currentTask.entry.panes).some((pane) => pane?.created && !pane.closed),
              'resolve_owned_panes_before_next_task',
            );
            runtime.operations.leaveTask(context);
          } else {
            context.ui.notify(renderTaskStatusReport(runtime.config.taskDir), 'info');
            sendKickoffIfNeeded(context, true);
            return;
          }
        }

        const existingTasks = listProjectTasks(repo).filter((task) =>
          targetGoal ? task.id === targetGoal || task.goal === targetGoal : !isTerminalTask(task),
        );

        let taskDir: string;
        let isResume = false;
        if (existingTasks.length > 0) {
          isResume = true;
          const taskOptions = existingTasks.map((task) => ({
            label: `${task.id}: ${formatTaskTitle(task.goal, 80)}`,
            task,
          }));
          const picked = await context.ui.select(
            '接续已有任务（沿用原状态，不复用过期批准）',
            taskOptions.map((item) => item.label),
          );
          const matched = taskOptions.find((item) => item.label === picked)?.task;
          assertCondition(matched, 'workflow_selection_cancelled');
          taskDir = matched.taskDir;
        } else {
          assertCondition(targetGoal.length > 0, 'workflow_goal_required');
          const normalizedGoal = parseTaskGoal(targetGoal);
          const profile = validateProjectProfile(await runtime.operations.ensureProfile(context));
          const existingChanges = listExistingChangesInScope(repo, profile.allowedPaths);
          const delivery = profile.policy.delivery ?? {
            action: 'local_only' as const,
            requireUserApproval: true,
          };
          const checkNames = Object.keys(profile.checks);
          const existingChangesText =
            existingChanges.length > 0
              ? `${existingChanges.length} 个文件（${existingChanges.slice(0, 5).join('、')}${existingChanges.length > 5 ? ' 等' : ''}）`
              : '无';
          const confirmBody = [
            `目标：${formatTaskGoalPreview(normalizedGoal)}`,
            `工作区模式：${profile.workspaceMode ?? 'shared'}`,
            `允许修改范围：${formatScopeDescription(profile.allowedPaths)}`,
            `范围内已有改动：${existingChangesText}`,
            `固定检查：${checkNames.length > 0 ? checkNames.join('、') : '未配置（自动跳过）'}`,
            `交付策略：${delivery.action}（${delivery.requireUserApproval ? '需用户批准' : '满足检查与审查要求后自动交付'}）`,
            ...(profile.constraints.length > 0 ? [`约束：${profile.constraints.join('；')}`] : []),
          ].join('\n');
          const confirmed = await context.ui.confirm(
            '确认本次任务目标与修改范围（不是代码批准）',
            confirmBody,
          );
          assertCondition(confirmed, 'user_declined');
          const created = createTask({
            repo,
            goal: normalizedGoal,
            profile,
            evidence: {
              reference: `Pi 会话 ${runtime.getSessionId(context)} 通过 /workflow 确认目标与范围`,
              quote: normalizedGoal,
              existingChanges,
            },
          });
          taskDir = created.taskDir;
        }

        const selected = loadTask(taskDir);
        if (isTerminalTask(selected)) {
          context.ui.notify(renderTaskStatusReport(taskDir), 'info');
          return;
        }
        await runtime.operations.attachTask(
          { taskDir, role: 'main', phase: 'planning', notify: true },
          context,
          true,
        );
        sendKickoffIfNeeded(context, isResume);
      } finally {
        runtime.activating = false;
      }
    },
  });
}
