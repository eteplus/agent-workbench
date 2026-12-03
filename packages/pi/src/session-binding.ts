import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

import {
  assertCondition,
  attachSessionToTask,
  hashBytes,
  leaveMainSession,
  RequestObserver,
  sealSessionInterval,
  validateRuntimeConfig,
  type DispatchContextOptions,
  type RuntimeConfig,
} from '@agent-workbench/workflow';

import type { ExtensionRuntime, PiContext } from './extension-state.ts';

export function createSessionBinding(runtime: ExtensionRuntime) {
  function sealMainSession(): void {
    if (runtime.config?.role !== 'main' || !runtime.lastContext) {
      return;
    }
    sealSessionInterval({
      taskDir: runtime.config.taskDir,
      sessionId: runtime.getSessionId(runtime.lastContext),
      sessionFile: runtime.lastContext.sessionManager.getSessionFile(),
    });
  }

  function leaveTask(context: PiContext, options?: { preservePromptPrefix?: boolean }): void {
    const preservePromptPrefix = options?.preservePromptPrefix === true;
    if (runtime.config) {
      leaveMainSession({
        taskDir: runtime.config.taskDir,
        mainSessionId: runtime.getSessionId(context),
        mainSessionFile: context.sessionManager.getSessionFile(),
      });
    }
    runtime.operations.stopSync();
    if (runtime.observer?.active) {
      runtime.observer.end(null, 'workflow_leave');
    }
    runtime.config = undefined;
    runtime.observer = undefined;
    runtime.pendingModelRun = null;
    runtime.rulesDigest = null;
    runtime.sentFullContext = false;
    runtime.warnedContextBudget = false;
    runtime.warnedContextTiers.clear();
    runtime.preDispatchToolCalls = 0;
    runtime.warnedExplorationTiers.clear();
    runtime.bindingInactive = true;
    if (!preservePromptPrefix) {
      runtime.frozenRulesSection = null;
      runtime.selectToolsForRole(null);
      runtime.normalToolSnapshot = null;
    }
    runtime.pi.appendEntry('workflow-binding', { inactive: true });
    runtime.clearUI(context);
  }

  function createDispatchContext(context: PiContext): DispatchContextOptions {
    assertCondition(runtime.config, 'workflow_not_attached');
    return {
      taskDir: runtime.config.taskDir,
      mainSessionId: runtime.getSessionId(context),
      mainSessionFile: context.sessionManager.getSessionFile(),
      mainPane: process.env.HERDR_PANE_ID ?? null,
      managed: process.env.HERDR_ENV === '1',
      extensionPath: runtime.extensionPath,
    };
  }

  async function attachTask(
    value: RuntimeConfig,
    context: PiContext,
    persist = false,
  ): Promise<void> {
    const validated = validateRuntimeConfig(value);
    if (runtime.config) {
      assertCondition(
        resolve(runtime.config.taskDir) === resolve(validated.config.taskDir) &&
          runtime.config.role === validated.config.role,
        'one_task_per_session_leave_first',
      );
    }

    runtime.config = validated.config;
    runtime.lastContext = context;
    runtime.phase = validated.config.phase ?? validated.config.role;
    runtime.attachmentError = null;
    runtime.bindingInactive = false;
    runtime.frozenRulesSection = null;

    const sessionId = runtime.getSessionId(context);
    const observationsFile = resolve(
      validated.config.taskDir,
      `evidence/requests-${hashBytes(sessionId)}.jsonl`,
    );
    runtime.observer = new RequestObserver(observationsFile, runtime.getObserverMetadata);
    runtime.observer.append({
      event: 'session_attached',
      at: new Date().toISOString(),
      actualSessionFile: context.sessionManager.getSessionFile() ?? null,
    });

    attachSessionToTask({
      taskDir: validated.config.taskDir,
      role: validated.config.role,
      sessionId,
      sessionFile: context.sessionManager.getSessionFile() ?? null,
      observationsFile,
      phase: runtime.phase,
    });

    runtime.selectToolsForRole(validated.config.role);
    runtime.refreshUI(context);

    if (persist) {
      if (validated.config.role === 'main') {
        runtime.config.activationId = randomUUID();
      }
      runtime.pi.appendEntry('workflow-binding', { ...runtime.config });
    }

    runtime.operations.stopSync();
    if (runtime.config.role === 'main' && runtime.config.notify) {
      await runtime.operations.startSync(context);
    }
  }

  return {
    sealMainSession,
    leaveTask,
    createDispatchContext,
    attachTask,
  };
}
