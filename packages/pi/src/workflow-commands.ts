import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  adoptMainSession,
  approveCurrentVersion,
  approveRoleReplacement,
  assertCondition,
  beginMainHandoff,
  buildArtifactCleanupPlan,
  buildRecoveryText,
  cancelMainHandoff,
  cleanupTaskPanes,
  cleanupTaskWorktree,
  cleanupTerminalArtifacts,
  findProjectRoot,
  findVerifiedLiveAgent,
  formatTaskGoalPreview,
  formatTaskTitle,
  getCurrentRunForRole,
  HerdrClient,
  isChildRole,
  isInsideDir,
  isTerminalTask,
  listProjectTasks,
  loadTask,
  recordApproval,
  renderTaskStatusReport,
  revalidateCurrentVersion,
  writeUsageSnapshot,
  type ApprovalKind,
  type ChildRole,
  type GitState,
} from '@agent-workbench/workflow';

import type { ExtensionRuntime, PiContext } from './extension-state.ts';

export function registerWorkflowCommands(runtime: ExtensionRuntime): void {
  runtime.pi.registerCommand('workflow:leave', {
    description: '没有正在运行的子任务且派发状态清晰时，解除当前会话与任务的绑定',
    handler: async (_args, rawContext) => {
      const context = rawContext as unknown as PiContext;
      await context.waitForIdle?.();
      assertCondition(runtime.config?.role === 'main', 'leave_requires_main');
      runtime.operations.leaveTask(context);
      context.ui.notify('已解除任务绑定，恢复普通聊天。', 'info');
    },
  });

  runtime.pi.registerCommand('workflow:approve', {
    description: '确认批准当前代码版本（不授权提交、推送或外部发布）',
    handler: async (_args, rawContext) => {
      const context = rawContext as unknown as PiContext;
      assertCondition(runtime.config?.role === 'main', 'workflow_main_required');
      await approveCurrentVersion({
        taskDir: runtime.config.taskDir,
        mainSessionId: runtime.getSessionId(context),
        dialog: context,
      });
      runtime.operations.requestSync(context, 'command:approve');
      runtime.pi.sendUserMessage(
        '用户已通过 /workflow:approve 批准当前代码版本，请调用 workflow_finalize 完成最终检查和交付（不要扩大为外部操作授权）。',
        { deliverAs: 'followUp' },
      );
    },
  });

  runtime.pi.registerCommand('workflow:revalidate', {
    description: '代码在审查通过后又发生变动时，确认按当前版本回到实施与重新审查',
    handler: async (_args, rawContext) => {
      const context = rawContext as unknown as PiContext;
      assertCondition(runtime.config?.role === 'main', 'workflow_main_required');
      const taskDir = runtime.config.taskDir;
      const mainSessionId = runtime.getSessionId(context);
      const revalidation = await revalidateCurrentVersion({
        taskDir,
        mainSessionId,
        dialog: context,
        isCurrentBinding: () =>
          runtime.config?.role === 'main' &&
          runtime.config.taskDir === taskDir &&
          runtime.getSessionId(context) === mainSessionId,
      });
      runtime.operations.requestSync(context, 'revalidate');
      context.ui.notify(
        `已确认按当前版本 ${revalidation.tree} 重新核验，请让原实施会话重新检查后再审查。`,
        'info',
      );
    },
  });

  runtime.pi.registerCommand('workflow:sync', {
    description: '立即同步一次子任务结果与未读通知',
    handler: async (_args, rawContext) => {
      const context = rawContext as unknown as PiContext;
      context.ui.notify(JSON.stringify(await runtime.operations.syncNow(context)), 'info');
    },
  });

  runtime.pi.registerCommand('workflow:status', {
    description: '查看当前任务状态、下一步操作和用量汇总',
    handler: async (_args, rawContext) => {
      const context = rawContext as unknown as PiContext;
      assertCondition(runtime.config, 'workflow_not_attached');
      runtime.refreshUI(context);
      context.ui.notify(renderTaskStatusReport(runtime.config.taskDir), 'info');
    },
  });

  runtime.pi.registerCommand('workflow:compact', {
    description: '携带恢复检查点压缩当前会话上下文',
    handler: async (_args, rawContext) => {
      const context = rawContext as unknown as PiContext;
      assertCondition(runtime.config, 'workflow_not_attached');
      const taskDir = runtime.config.taskDir;
      const summary = buildRecoveryText(taskDir);
      context.compact?.({
        customInstructions: `保留任务目标、范围、已确认决定、审查与待办。当前摘要：\n${summary}`,
        onComplete: () => {
          runtime.pi.sendMessage(
            {
              customType: 'workflow-checkpoint',
              content: buildRecoveryText(taskDir),
              display: false,
            },
            { triggerTurn: false },
          );
          runtime.warnedContextBudget = false;
        },
        onError: (error) => context.ui.notify(`压缩失败，保持原会话：${error.message}`, 'error'),
      });
    },
  });

  runtime.pi.registerCommand('workflow:handoff', {
    description: '将当前任务安全交接给全新主会话',
    handler: async (_args, rawContext) => {
      const context = rawContext as unknown as PiContext;
      assertCondition(runtime.config?.role === 'main', 'handoff_main_only');
      assertCondition(typeof context.newSession === 'function', 'new_session_unsupported');
      await context.waitForIdle?.();

      const prior = { ...runtime.config };
      const oldSessionId = runtime.getSessionId(context);
      const summary = buildRecoveryText(prior.taskDir);
      beginMainHandoff(prior.taskDir, oldSessionId);

      try {
        const result = await context.newSession({
          setup: (manager) => {
            manager.appendCustomEntry('workflow-binding', {
              taskDir: prior.taskDir,
              role: 'main',
              notify: prior.notify,
            });
          },
          withSession: async (fresh) => {
            assertCondition(
              loadTask(prior.taskDir).entry.mainSessionId === fresh.sessionManager.getSessionId(),
              'handoff_replacement_not_attached',
            );
            await fresh.sendUserMessage(`从检查点继续当前任务，不要沿用过期批准：\n${summary}`);
          },
        });
        if (result?.cancelled) {
          cancelMainHandoff(prior.taskDir, oldSessionId);
          context.ui.notify('已取消新建会话，继续保留当前主会话绑定。', 'info');
        }
      } catch (error) {
        cancelMainHandoff(prior.taskDir, oldSessionId);
        throw error;
      }
    },
  });

  runtime.pi.registerCommand('workflow:authorize', {
    description: '读取任务目录里的授权申请文件，由你逐项确认后写入批准记录',
    handler: async (pathArg, rawContext) => {
      const context = rawContext as unknown as PiContext;
      assertCondition(context.hasUI, 'human_confirmation_required');
      const rawPath = pathArg.trim();
      assertCondition(rawPath.length > 0, 'authorize_path_required');

      let task;
      let target: string;
      const attached = Boolean(runtime.config);
      if (runtime.config) {
        task = loadTask(runtime.config.taskDir);
        const candidate = resolve(task.repo, rawPath);
        assertCondition(existsSync(candidate), 'receipt_outside_task');
        target = realpathSync(candidate);
        assertCondition(
          isInsideDir(realpathSync(task.taskDir), target, false),
          'receipt_outside_task',
        );
      } else {
        const repo = findProjectRoot(context.cwd);
        const candidate = resolve(repo, rawPath);
        assertCondition(existsSync(candidate), 'receipt_outside_task');
        target = realpathSync(candidate);
        const matched = listProjectTasks(repo).find((item) =>
          isInsideDir(realpathSync(item.taskDir), target, false),
        );
        assertCondition(matched, 'receipt_outside_task');
        task = matched;
      }

      const approval = JSON.parse(readFileSync(target, 'utf8')) as {
        kind: ApprovalKind;
        taskId?: string;
        runId?: string;
        tree?: string;
        scope?: string[];
        gitState?: GitState;
        actionDigest?: string;
        evidence?: { quote?: string; reference?: string };
        source?: string;
      };
      if (!attached) {
        assertCondition(approval.kind === 'external', 'workflow_not_attached');
      }
      assertCondition(
        await context.ui.confirm('确认本项授权', JSON.stringify(approval, null, 2)),
        'user_declined',
      );
      recordApproval(task.taskDir, approval);
      context.ui.notify(`已保存本项授权记录（任务 ${task.id}）。`, 'info');
      const summaryLine = approval.source?.trim() ? `\n授权内容：${approval.source.trim()}` : '';
      runtime.pi.sendUserMessage(
        `用户已通过 /workflow:authorize 确认任务 ${task.id} 的本项 ${approval.kind} 授权（文件：${rawPath}）。${summaryLine}\n请严格在本次授权范围内继续执行，不要扩大授权范围。`,
        { deliverAs: 'followUp' },
      );
    },
  });

  runtime.pi.registerCommand('workflow:adopt', {
    description: '旧主会话意外关闭后，由当前会话接管该任务',
    handler: async (_args, rawContext) => {
      const context = rawContext as unknown as PiContext;
      assertCondition(context.hasUI, 'human_confirmation_required');
      assertCondition(!runtime.config, 'leave_current_task_before_adopt');
      const repo = findProjectRoot(context.cwd);
      const candidates = listProjectTasks(repo).filter((task) => !isTerminalTask(task));
      assertCondition(candidates.length > 0, 'workflow_task_missing');
      const candidateOptions = candidates.map((task) => ({
        label: `${task.id}: ${formatTaskTitle(task.goal, 80)}`,
        task,
      }));
      const selected = await context.ui.select(
        '选择要接管的任务（请先确认旧主会话已经关闭）',
        candidateOptions.map((item) => item.label),
      );
      const matched = candidateOptions.find((item) => item.label === selected)?.task;
      assertCondition(matched, 'workflow_selection_cancelled');
      const reasonInput = await context.ui.input('请输入接管原因', '旧主会话意外关闭');
      const reason = reasonInput?.trim() ?? '';
      assertCondition(reason.length > 0, 'adopt_reason_required');
      assertCondition(
        await context.ui.confirm(
          '确认接管任务',
          `任务：${matched.id}\n目标：${formatTaskGoalPreview(matched.goal)}\n旧主会话：${matched.entry.mainSessionId ?? '无'}\n接管不会批准代码或改动轮次结果。`,
        ),
        'user_declined',
      );
      adoptMainSession({
        taskDir: matched.taskDir,
        newSessionId: runtime.getSessionId(context),
        reason,
      });
      await runtime.operations.attachTask(
        { taskDir: matched.taskDir, role: 'main', phase: 'planning', notify: true },
        context,
        true,
      );
      context.ui.notify(`已接管任务 ${matched.id}。`, 'info');
    },
  });

  runtime.pi.registerCommand('workflow:replace', {
    description: '原子代理会话损坏或不可用时，明确批准下次派发改用全新子会话',
    handler: async (args, rawContext) => {
      const context = rawContext as unknown as PiContext;
      assertCondition(
        runtime.config?.role === 'main' && context.hasUI,
        'human_confirmation_required',
      );
      const task = loadTask(runtime.config.taskDir);
      const trimmed = args.trim();
      let role: ChildRole;
      if (trimmed) {
        assertCondition(isChildRole(trimmed), 'invalid_role');
        role = trimmed;
      } else {
        const picked = await context.ui.select('选择允许替换子会话的角色', [
          'implementer',
          'reviewer',
          'researcher',
          'tester',
        ]);
        assertCondition(picked && isChildRole(picked), 'replace_cancelled');
        role = picked;
      }

      const existing = getCurrentRunForRole(task, role);
      const agent = task.agents[role];
      const existingPane = existing?.paneId ?? agent?.pane;
      const existingName = existing?.agentName ?? agent?.name;
      let liveNote = '当前未检测到活跃子代理';
      if (existing && existingPane && process.env.HERDR_ENV === '1') {
        try {
          const herdr = new HerdrClient({ managed: true, repo: () => task.repo });
          const live = findVerifiedLiveAgent(await herdr.listAgents(), {
            name: existingName,
            pane: existingPane,
            sessionFile: existing.sessionFile,
          });
          if (live) {
            liveNote = `检测到原窗口仍在运行（${existingPane}），确认前请先检查是否需要关闭`;
          }
        } catch {
          liveNote = 'Herdr 状态暂不可查';
        }
      }

      const reasonInput = await context.ui.input(
        `替换 ${role} 子会话的原因`,
        '原会话已退出或不可用',
      );
      const reason = reasonInput?.trim() ?? '';
      assertCondition(reason.length > 0, 'replacement_reason_required');
      assertCondition(
        await context.ui.confirm(
          `确认下次派发允许替换 ${role} 会话`,
          `${liveNote}\n原因：${reason}\n此操作只允许下次派发新开窗口，不会自动派发或批准代码。`,
        ),
        'user_declined',
      );
      approveRoleReplacement({
        taskDir: task.taskDir,
        mainSessionId: runtime.getSessionId(context),
        role,
        reason,
      });
      context.ui.notify(`已记录 ${role} 会话替换许可。`, 'info');
    },
  });

  runtime.pi.registerCommand('workflow:cleanup', {
    description: '对已交付或已停止的任务核对并清理子窗口与中间产物',
    handler: async (_args, rawContext) => {
      const context = rawContext as unknown as PiContext;
      assertCondition(
        runtime.config?.role === 'main' && context.hasUI,
        'human_confirmation_required',
      );
      const task = loadTask(runtime.config.taskDir);
      assertCondition(isTerminalTask(task), 'task_not_terminal');
      const plan = buildArtifactCleanupPlan(task.taskDir);
      assertCondition(
        await context.ui.confirm('确认执行终态清理', JSON.stringify(plan, null, 2)),
        'user_declined',
      );
      const panes = await cleanupTaskPanes(runtime.operations.createDispatchContext(context));
      const artifacts = cleanupTerminalArtifacts(task.taskDir);
      const worktreeCleanup =
        task.workspaceMode === 'worktree' ? cleanupTaskWorktree(loadTask(task.taskDir)) : null;
      runtime.refreshUI(context);
      context.ui.notify(JSON.stringify({ panes, artifacts, worktreeCleanup }, null, 2), 'info');
    },
  });

  runtime.pi.registerCommand('workflow:usage', {
    description: '汇总当前任务各会话的请求数与已知估算费用',
    handler: async (_args, rawContext) => {
      const context = rawContext as unknown as PiContext;
      assertCondition(runtime.config, 'workflow_not_attached');
      const summary = writeUsageSnapshot(runtime.config.taskDir);
      context.ui.notify(
        summary
          ? JSON.stringify({ ...summary, rows: undefined }, null, 2)
          : '暂无可汇总的会话日志。',
        'info',
      );
    },
  });
}
