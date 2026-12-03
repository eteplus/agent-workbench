import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  assertCondition,
  buildEntryContextJson,
  findProjectRoot,
  formatErrorMessage,
  hashBytes,
  isDispatchPending,
  isTerminalTask,
  listTrustedRuleFiles,
  loadTask,
  markNotificationsDelivered,
  recordAgentNotice,
  recordAssistantObservation,
  validateRuntimeConfig,
  writeUsageSnapshot,
  type AssistantMessageLike,
  type Role,
  type RunRecord,
  type RuntimeConfig,
  type TaskSnapshot,
} from '@agent-workbench/workflow';

import type { ExtensionRuntime, PiContext } from './extension-state.ts';

export function decideCacheWarmingAction(
  task: TaskSnapshot,
  role: Role,
  currentRun: RunRecord | null,
): { action: 'stop' } | undefined {
  if (role === 'main') {
    if (
      isTerminalTask(task) ||
      task.runs.some((run) => run.status === 'running') ||
      isDispatchPending(task.entry.operation)
    ) {
      return { action: 'stop' };
    }
    return undefined;
  }
  return currentRun?.status === 'running' ? undefined : { action: 'stop' };
}

export function computeEffectiveContextLimit(
  role: Role,
  policyContextTokens: number,
  contextWindow?: number,
): number {
  const absoluteLimit =
    role === 'main' ? policyContextTokens : Math.max(policyContextTokens * 2, 320_000);
  if (typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0) {
    return Math.min(absoluteLimit, Math.floor(contextWindow * 0.75));
  }
  return absoluteLimit;
}

function readCoreRuleBundle(repo: string): string {
  return listTrustedRuleFiles(repo)
    .filter((filePath) => /core\/(workflow|permissions)\.md$/.test(filePath))
    .map((filePath) => `${filePath}\n${readFileSync(filePath, 'utf8')}`)
    .join('\n\n');
}

function parseSuppliedConfig(spec: string): unknown {
  const trimmed = spec.trim();
  if (trimmed.startsWith('{')) {
    return JSON.parse(trimmed);
  }
  assertCondition(existsSync(trimmed), 'workflow_config_file_missing');
  return JSON.parse(readFileSync(trimmed, 'utf8'));
}

export function registerEventHooks(runtime: ExtensionRuntime): void {
  async function handleSessionStart(_event: unknown, rawContext: unknown): Promise<void> {
    const context = rawContext as PiContext;
    runtime.clearUI(runtime.lastContext);
    runtime.clearUI(context);
    runtime.operations.stopSync();
    try {
      runtime.operations.sealMainSession();
    } catch {
      // 旧会话已经结束或文件不可读时不阻塞新会话初始化。
    }
    if (runtime.observer?.active) {
      runtime.observer.end(null, 'session_switch');
    }
    runtime.pendingModelRun = null;
    runtime.observer = undefined;
    runtime.config = undefined;
    runtime.queuedNotificationIds.clear();
    runtime.rulesDigest = null;
    runtime.frozenRulesSection = null;
    runtime.sentFullContext = false;
    runtime.warnedContextBudget = false;
    runtime.warnedContextTiers.clear();
    runtime.preDispatchToolCalls = 0;
    runtime.warnedExplorationTiers.clear();
    runtime.attachmentError = null;
    runtime.lastContext = context;

    const history =
      context.sessionManager.getBranch?.() ?? context.sessionManager.getEntries?.() ?? [];
    const bindingEntry = [...history]
      .reverse()
      .find(
        (item) =>
          (item.type === 'custom' && item.customType === 'workflow-binding') ||
          (item.type === 'message' && item.message?.customType === 'workflow-binding'),
      );
    const binding = (bindingEntry?.data ?? bindingEntry?.message?.details) as
      | (Partial<RuntimeConfig> & { inactive?: boolean })
      | undefined;
    runtime.bindingInactive = binding?.inactive === true;

    const explicitSpec = runtime.getConfiguredSpec();
    if (runtime.bindingInactive || (!explicitSpec && !binding?.taskDir)) {
      runtime.selectToolsForRole(null);
      return;
    }

    try {
      const suppliedRaw =
        binding?.role !== 'main' && explicitSpec ? parseSuppliedConfig(explicitSpec) : binding;
      const { config, task } = validateRuntimeConfig(suppliedRaw);
      if (binding?.taskDir) {
        assertCondition(
          resolve(binding.taskDir) === resolve(config.taskDir) && binding.role === config.role,
          'one_task_per_session_leave_first',
        );
      }
      assertCondition(
        findProjectRoot(context.cwd) === task.repo,
        'workflow_binding_project_mismatch',
      );
      await runtime.operations.attachTask(
        config,
        context,
        config.role !== 'main' && !isDeepStrictEqual(config, binding),
      );
    } catch (error) {
      const message = formatErrorMessage(error);
      runtime.attachmentError = message;
      runtime.config = undefined;
      context.ui.notify(`工作流配置无效，模型工具已暂停：${message}`, 'error');
    }
  }

  runtime.pi.on('session_start', handleSessionStart);
  runtime.pi.on('session_tree', handleSessionStart);

  function guardSessionNavigation(_event: unknown, rawContext: unknown) {
    const context = rawContext as unknown as PiContext;
    if (!runtime.activating && runtime.config?.role !== 'main') {
      return undefined;
    }
    if (!runtime.activating && runtime.config) {
      const task = loadTask(runtime.config.taskDir);
      const busy =
        task.runs.some((run) => run.status === 'running') ||
        isDispatchPending(task.entry.operation);
      if (!busy) {
        return undefined;
      }
    }
    context.ui.notify('当前还有正在运行的子任务或未确认的派发，请先处理完再切换会话。', 'warning');
    return { cancel: true };
  }

  runtime.pi.on('session_before_switch', guardSessionNavigation);
  runtime.pi.on('session_before_fork', guardSessionNavigation);
  runtime.pi.on('session_before_tree', guardSessionNavigation);

  runtime.pi.on('session_compact', () => {
    runtime.rulesDigest = null;
    runtime.sentFullContext = false;
    runtime.warnedContextBudget = false;
    runtime.warnedContextTiers.clear();
  });

  runtime.pi.on('agent_settled', (_event, rawContext) => {
    const context = rawContext as unknown as PiContext;
    runtime.stopToolsAfterDispatch = null;
    if (!runtime.config) {
      return;
    }
    if (runtime.config.role !== 'main') {
      const run = runtime.getCurrentRun();
      if (run && run.status === 'running') {
        try {
          recordAgentNotice(runtime.config.taskDir, run.runId, 'agent_idle_without_finish');
        } catch (error) {
          context.ui.notify(`记录子代理停滞提醒失败：${formatErrorMessage(error)}`, 'warning');
        }
      }
      return;
    }

    try {
      const task = loadTask(runtime.config.taskDir);
      if (task.entry.deliveredAt && task.entry.cleanup?.complete) {
        runtime.operations.sealMainSession();
        writeUsageSnapshot(task.taskDir);
        runtime.operations.leaveTask(context, { preservePromptPrefix: true });
      } else {
        runtime.operations.requestSync(context, 'agent_settled');
      }
    } catch (error) {
      context.ui.notify(`任务收尾或用量汇总失败：${formatErrorMessage(error)}`, 'error');
    }
  });

  runtime.pi.on('session_shutdown', async () => {
    for (const active of runtime.activeChecks.values()) {
      active.controller.abort();
    }
    await Promise.allSettled([...runtime.activeChecks.values()].map((item) => item.promise));
    try {
      runtime.operations.sealMainSession();
    } catch (error) {
      runtime.lastContext?.ui.notify(
        `会话用量区间未能完整保存：${formatErrorMessage(error)}`,
        'error',
      );
    } finally {
      runtime.pendingModelRun = null;
      runtime.operations.stopSync();
      if (runtime.observer?.active) {
        runtime.observer.end(null, 'session_shutdown');
      }
      runtime.config = undefined;
      runtime.stopToolsAfterDispatch = null;
      runtime.normalToolSnapshot = null;
      runtime.warnedContextBudget = false;
      runtime.warnedContextTiers.clear();
      runtime.preDispatchToolCalls = 0;
      runtime.warnedExplorationTiers.clear();
      runtime.queuedNotificationIds.clear();
      runtime.clearUI(runtime.lastContext);
    }
  });

  runtime.pi.on('turn_start', (event) => {
    runtime.turnIndex =
      typeof event.turnIndex === 'number' ? event.turnIndex : runtime.turnIndex + 1;
    if (runtime.config) {
      runtime.selectToolsForRole(runtime.config.role);
    }
  });

  runtime.pi.on('turn_end', (event) => {
    if (
      runtime.stopToolsAfterDispatch !== null &&
      typeof event.turnIndex === 'number' &&
      event.turnIndex >= runtime.stopToolsAfterDispatch
    ) {
      runtime.stopToolsAfterDispatch = null;
    }
  });

  runtime.pi.on('before_agent_start', (event, rawContext) => {
    const promptOptions = (
      event as {
        prompt?: string;
        systemPromptOptions?: {
          selectedTools?: string[];
          sections?: Record<string, string>;
          forceSystemPrompt?: boolean;
        };
      }
    ).systemPromptOptions;
    if (!runtime.config) {
      if (
        runtime.frozenRulesSection &&
        promptOptions?.sections &&
        !promptOptions.forceSystemPrompt
      ) {
        promptOptions.sections.agent_workbench_rules = runtime.frozenRulesSection;
      }
      return undefined;
    }
    const context = rawContext as unknown as PiContext;
    const roleTools = runtime.selectToolsForRole(runtime.config.role);

    if (Array.isArray(promptOptions?.selectedTools)) {
      promptOptions.selectedTools = [
        ...new Set([
          ...promptOptions.selectedTools.filter(
            (name) =>
              !runtime.registeredTools.has(name) &&
              (runtime.pi.getActiveTools?.().includes(name) ?? true),
          ),
          ...roleTools,
        ]),
      ];
    }

    runtime.lastContext = context;
    const promptText = (event as { prompt?: string }).prompt ?? '';
    runtime.reason =
      promptText.includes('[workflow-event:') || promptText.startsWith('子任务更新：')
        ? 'validated_child_event'
        : 'user_prompt';

    if (runtime.config.role !== 'main') {
      const run = runtime.getCurrentRun();
      const sessionFile = context.sessionManager.getSessionFile();
      assertCondition(
        run && sessionFile && resolve(run.sessionFile) === resolve(sessionFile),
        'run_session_or_role_mismatch',
      );
    }

    const task = loadTask(runtime.config.taskDir);
    const rules = readCoreRuleBundle(task.repo);
    runtime.refreshUI(context);

    const contextMode = runtime.sentFullContext ? 'delta' : 'full';
    const contextPayload = buildEntryContextJson(
      runtime.config.taskDir,
      runtime.config.role,
      contextMode,
    );
    runtime.sentFullContext = true;
    if (promptOptions?.sections && !promptOptions.forceSystemPrompt) {
      runtime.frozenRulesSection = rules;
      promptOptions.sections.agent_workbench_rules = rules;
      return {
        message: {
          customType: 'workflow-context',
          display: false,
          content:
            contextMode === 'delta'
              ? contextPayload
              : `${contextPayload}\n核心规则已放在独立系统分段中，请按当前阶段推进。`,
        },
      };
    }

    const digest = hashBytes(rules);
    const changed = runtime.rulesDigest !== digest;
    runtime.rulesDigest = digest;
    return {
      message: {
        customType: 'workflow-context',
        display: false,
        content:
          contextPayload +
          (changed ? `\n核心规则：\n${rules}` : '\n核心规则没有变化，已在本会话提供。'),
      },
    };
  });

  runtime.pi.on('before_provider_request', (event, rawContext) => {
    if (!runtime.config) {
      return;
    }
    const context = rawContext as unknown as PiContext;
    runtime.pendingModelRun = runtime.getModelBinding(context, true);
    runtime.lastContext = context;
    runtime.observer?.begin(event.payload, {
      model: context.model,
      thinking: runtime.pi.getThinkingLevel?.() ?? null,
    });
    const usage = context.getContextUsage?.();
    const tokens = typeof usage?.tokens === 'number' ? usage.tokens : 0;
    const task = loadTask(runtime.config.taskDir);
    const limit = computeEffectiveContextLimit(
      runtime.config.role,
      task.policy.contextTokens,
      usage?.contextWindow,
    );
    if (!runtime.warnedContextBudget && tokens >= limit) {
      runtime.warnedContextBudget = true;
      context.ui.notify(
        `当前上下文约 ${tokens} tokens（预算上限 ${limit}），建议先保存恢复检查点，再考虑压缩或切换新会话。`,
        'warning',
      );
    }
  });

  runtime.pi.on('cache_warming_decision', () => {
    if (!runtime.config) {
      return undefined;
    }
    try {
      const task = loadTask(runtime.config.taskDir);
      return decideCacheWarmingAction(task, runtime.config.role, runtime.getCurrentRun());
    } catch {
      return { action: 'stop' };
    }
  });

  runtime.pi.on('after_provider_response', (event) => {
    runtime.observer?.response(event as { status?: number; headers?: Record<string, unknown> });
  });

  runtime.pi.on('message_end', (event) => {
    if (!runtime.config || !runtime.lastContext) {
      return;
    }
    const message = event.message as unknown as AssistantMessageLike;
    if (message.role === 'assistant') {
      const binding = runtime.pendingModelRun;
      runtime.pendingModelRun = null;
      const fallback = !binding ? runtime.getModelBinding(runtime.lastContext) : null;
      let runBinding: {
        runId: string;
        role: string;
        sessionId: string;
        unattributed?: boolean;
      } | null = null;
      if (binding) {
        runBinding = { runId: binding.runId, role: binding.role, sessionId: binding.sessionId };
      } else if (fallback) {
        runBinding = {
          runId: fallback.runId,
          role: fallback.role,
          sessionId: fallback.sessionId,
          unattributed: true,
        };
      }
      recordAssistantObservation({
        taskDir: runtime.config.taskDir,
        sessionId: runtime.getSessionId(runtime.lastContext),
        role: runtime.config.role,
        runBinding,
        message,
        expectedResponseModel: runtime.config.expectedResponseModel ?? null,
        family: runtime.config.family ?? null,
      });
      runtime.observer?.end(message);
      runtime.reason = 'tool_or_turn_continuation';
    } else if (message.role === 'user') {
      markNotificationsDelivered(runtime.config.taskDir, message.content);
    }
  });
}
