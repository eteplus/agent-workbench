import {
  assertCondition,
  findProjectRoot,
  formatTaskTitle,
  isDispatchPending,
  listProjectTasks,
  listTaskMenuActions,
  loadTask,
  reconcilePendingDispatch,
  renderTaskStatusReport,
  resolveUncertainDispatchByUser,
  runDoctor,
  type RegisteredCommandInfo,
} from '@agent-workbench/workflow';

import type { ExtensionRuntime, PiContext } from './extension-state.ts';

export function createWorkflowMenu(runtime: ExtensionRuntime) {
  async function runDiagnose(context: PiContext): Promise<void> {
    const commands = (runtime.pi.getCommands?.() ?? []) as unknown as RegisteredCommandInfo[];
    const report = await runDoctor({
      cwd: context.cwd,
      taskDir: runtime.config?.taskDir,
      extensionPath: runtime.extensionPath,
      runtime: {
        commands,
        metrics: runtime.metrics,
      },
    });
    context.ui.notify(JSON.stringify(report, null, 2), 'info');
  }

  async function openMenu(context: PiContext): Promise<string | undefined> {
    if (!runtime.config) {
      const choice = await context.ui.select('工作流：当前会话没有绑定任务', [
        '只读诊断',
        '开始新任务',
        '接续已有任务',
      ]);
      if (choice === '只读诊断') {
        await runDiagnose(context);
        return undefined;
      }
      if (choice === '开始新任务') {
        const promptTitle = '请输入任务目标（支持多行与长文本，下一步会让你确认修改范围）';
        return typeof context.ui.editor === 'function'
          ? context.ui.editor(promptTitle, '')
          : context.ui.input(promptTitle);
      }
      if (choice === '接续已有任务') {
        const tasks = listProjectTasks(findProjectRoot(context.cwd));
        if (tasks.length === 0) {
          context.ui.notify('当前项目还没有任务，输入 /workflow <目标> 开始新任务。', 'info');
          return undefined;
        }
        const taskOptions = tasks.map((task) => ({
          label: `${task.id}: ${formatTaskTitle(task.goal, 80)}`,
          id: task.id,
        }));
        const selected = await context.ui.select(
          '选择要接续的任务',
          taskOptions.map((item) => item.label),
        );
        return taskOptions.find((item) => item.label === selected)?.id;
      }
      return undefined;
    }

    const { panel, actions } = listTaskMenuActions(runtime.config.taskDir);
    runtime.refreshUI(context);

    const pickedLabel = await context.ui.select(
      `当前阶段：${panel.phase}；下一步由 ${panel.nextActor} 处理`,
      actions.map((item) => item.label),
    );
    const chosen = actions.find((item) => item.label === pickedLabel);
    if (!chosen) {
      return undefined;
    }

    switch (chosen.id) {
      case 'view_status':
        context.ui.notify(renderTaskStatusReport(runtime.config.taskDir), 'info');
        return undefined;

      case 'doctor':
        await runDiagnose(context);
        return undefined;

      case 'sync':
        await runtime.operations.syncNow(context);
        return undefined;

      case 'approve_hint':
        context.ui.notify(
          '请先检查实际代码差异和审查报告，确认无误后输入 /workflow:approve 批准当前版本。',
          'info',
        );
        return undefined;

      case 'resolve_dispatch': {
        assertCondition(
          runtime.config.role === 'main' && context.hasUI,
          'human_confirmation_required',
        );
        const dispatchContext = runtime.operations.createDispatchContext(context);
        const reconciled = await reconcilePendingDispatch(dispatchContext);
        if (reconciled.resolved) {
          runtime.refreshUI(context);
          context.ui.notify(reconciled.message, 'info');
          return undefined;
        }
        const latest = loadTask(runtime.config.taskDir);
        if (!isDispatchPending(latest.entry.operation)) {
          runtime.refreshUI(context);
          context.ui.notify('派发状态已恢复正常。', 'info');
          return undefined;
        }
        const action = await context.ui.select(
          `无法自动确认派发结果（${reconciled.reason}），请核对 Herdr 窗口后选择处理方式`,
          ['确认子代理已收到指令（标为已发送）', '确认子代理未执行（撤销本次空轮次）'],
        );
        if (!action) {
          return undefined;
        }
        const markAs = action.includes('撤销') ? 'aborted' : 'sent';
        const confirmed = await context.ui.confirm(
          '确认人工解除派发状态',
          `即将把当前未决派发标记为 ${markAs === 'sent' ? '已发送' : '已撤销'}。该操作不会自动重派，也不会批准代码。`,
        );
        if (!confirmed) {
          return undefined;
        }
        resolveUncertainDispatchByUser({
          taskDir: runtime.config.taskDir,
          mainSessionId: runtime.getSessionId(context),
          markAs,
        });
        runtime.refreshUI(context);
        context.ui.notify('已按你的确认更新派发状态。', 'info');
        return undefined;
      }

      case 'request_main_continue':
        if (context.isIdle() && !context.hasPendingMessages?.()) {
          runtime.pi.sendUserMessage(
            `[workflow-user-continue] 用户请求继续当前任务：${panel.next}。不扩大范围，也不代替代码批准或外部操作授权。`,
            { deliverAs: 'followUp' },
          );
        } else {
          context.ui.notify('主会话正在处理或已有排队消息，不重复发送。', 'info');
        }
        return undefined;
    }
  }

  return { runDiagnose, openMenu };
}

export function registerWorkflowMenu(runtime: ExtensionRuntime): void {
  runtime.pi.registerCommand('workflow:doctor', {
    description: '只读检查环境、项目配置和当前任务状态，不修改任何文件',
    handler: async (_args, rawContext) => {
      const context = rawContext as unknown as PiContext;
      await runtime.operations.runDiagnose(context);
      runtime.refreshUI(context);
    },
  });
}
