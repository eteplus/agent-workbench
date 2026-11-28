import { checkToolAccess, loadTask, type TaskSnapshot } from '@agent-workbench/workflow';

import { computeEffectiveContextLimit } from './event-hooks.ts';
import type { ExtensionRuntime, PiContext } from './extension-state.ts';
import { compactToolResult, type ToolResultEventLike } from './tool-results.ts';

const DISPATCH_STOP_TOOLS = new Set(['workflow_dispatch', 'workflow_rework', 'workflow_resume']);

function collectMainBudgetAdvisories(
  runtime: ExtensionRuntime,
  task: TaskSnapshot,
  toolName: string | undefined,
): string[] {
  const advisories: string[] = [];

  if (
    typeof toolName === 'string' &&
    !toolName.startsWith('workflow_') &&
    !task.runs.some((run) => run.role === 'implementer')
  ) {
    runtime.preDispatchToolCalls += 1;
    let tier: 20 | 40 | null = null;
    if (runtime.preDispatchToolCalls >= 40 && !runtime.warnedExplorationTiers.has(40)) {
      tier = 40;
    } else if (runtime.preDispatchToolCalls >= 20 && !runtime.warnedExplorationTiers.has(20)) {
      tier = 20;
    }
    if (tier !== null) {
      runtime.warnedExplorationTiers.add(tier);
      advisories.push(
        task.agents.researcher
          ? `[workflow-budget] 主会话在派发 implementer 前已调用 ${runtime.preDispatchToolCalls} 次非工作流工具；若有跨模块细节需深查，请通过 workflow_dispatch(role="researcher") 外包，或尽快收敛方案派发 implementer。`
          : `[workflow-budget] 主会话在派发 implementer 前已调用 ${runtime.preDispatchToolCalls} 次非工作流工具；请避免继续深挖实现细节，尽快收敛方案并通过 workflow_dispatch(role="implementer") 交给实施者推进。`,
      );
    }
  }

  const usage = runtime.lastContext?.getContextUsage?.();
  if (typeof usage?.tokens === 'number' && usage.tokens > 0) {
    const limit = computeEffectiveContextLimit(
      'main',
      task.policy.contextTokens,
      usage.contextWindow,
    );
    if (usage.tokens >= limit && !runtime.warnedContextTiers.has('100')) {
      runtime.warnedContextTiers.add('80');
      runtime.warnedContextTiers.add('100');
      advisories.push(
        `[workflow-budget] 主会话上下文约 ${usage.tokens} tokens，已达预算上限 ${limit} tokens；请停止大段读盘，优先收敛并调用 workflow_checkpoint 保存状态，必要时 /compact 或 /workflow:handoff。`,
      );
    } else if (usage.tokens >= Math.floor(limit * 0.8) && !runtime.warnedContextTiers.has('80')) {
      runtime.warnedContextTiers.add('80');
      advisories.push(
        `[workflow-budget] 主会话上下文约 ${usage.tokens} tokens，已达预算上限（${limit} tokens）的 80%；请控制读取粒度并尽快派发或收敛。`,
      );
    }
  }

  return advisories;
}

export function registerToolHooks(runtime: ExtensionRuntime): void {
  runtime.pi.on('tool_call', (event, rawContext) => {
    const context = rawContext as unknown as PiContext;
    if (
      ((runtime.getConfiguredSpec() && !runtime.bindingInactive) || runtime.attachmentError) &&
      !runtime.config
    ) {
      return {
        block: true,
        reason: runtime.attachmentError ?? 'workflow_not_attached',
        terminate: true,
      };
    }
    if (!runtime.config) {
      return undefined;
    }
    if (runtime.stopToolsAfterDispatch === runtime.turnIndex) {
      return {
        block: true,
        reason: '已完成派发，请用一句简短中文告诉用户当前状态，然后结束本次回复，不要再调用工具。',
        terminate: true,
      };
    }

    const inputObject =
      event.input && typeof event.input === 'object'
        ? (event.input as Record<string, unknown>)
        : {};
    const inputPath = typeof inputObject.path === 'string' ? inputObject.path : undefined;

    try {
      const task = loadTask(runtime.config.taskDir);
      const decision = checkToolAccess({
        task,
        role: runtime.config.role,
        sessionId: runtime.getSessionId(context),
        sessionFile: context.sessionManager.getSessionFile(),
        workingDirectory: context.cwd,
        toolName: event.toolName,
        inputPath,
      });
      if (!decision.allowed) {
        return {
          block: true,
          reason: decision.reason ?? 'tool_not_allowed',
          terminate: Boolean(decision.terminate),
        };
      }
    } catch (error) {
      return {
        block: true,
        reason: error instanceof Error ? error.message : String(error),
        terminate: true,
      };
    }
    return undefined;
  });

  runtime.pi.on('tool_result', (event) => {
    try {
      if (!runtime.config) {
        return undefined;
      }
      const eventLike = event as unknown as ToolResultEventLike;
      const compacted = compactToolResult(eventLike, runtime.config.taskDir);
      let task: TaskSnapshot | undefined;
      if (
        runtime.config.role === 'main' &&
        ((DISPATCH_STOP_TOOLS.has(event.toolName) && !event.isError) || !eventLike.parentToolCallId)
      ) {
        try {
          task = loadTask(runtime.config.taskDir);
        } catch {
          task = undefined;
        }
      }
      if (
        runtime.config.role === 'main' &&
        DISPATCH_STOP_TOOLS.has(event.toolName) &&
        !event.isError &&
        task?.runs.some((run) => run.status === 'running')
      ) {
        runtime.stopToolsAfterDispatch = runtime.turnIndex + 1;
      }

      const advisories =
        runtime.config.role === 'main' && !eventLike.parentToolCallId && task
          ? collectMainBudgetAdvisories(runtime, task, event.toolName)
          : [];
      if (advisories.length > 0) {
        const suffix = `\n\n${advisories.join('\n')}`;
        if (compacted) {
          compacted.content = [{ type: 'text', text: `${compacted.content[0].text}${suffix}` }];
          return compacted;
        }
        const content = [
          ...((eventLike.content ?? []) as { type: string; text?: string }[]),
          { type: 'text' as const, text: suffix },
        ];
        return {
          content,
          ...(eventLike.structuredContent !== undefined
            ? { structuredContent: eventLike.structuredContent }
            : {}),
        } as unknown as ReturnType<typeof compactToolResult>;
      }
      return compacted;
    } finally {
      if (runtime.config) {
        runtime.selectToolsForRole(runtime.config.role);
      }
    }
  });
}
