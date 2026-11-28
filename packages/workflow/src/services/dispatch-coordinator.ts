import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

import { getCurrentTimestamp } from '#base/clock';
import { hashBytes } from '#base/crypto';
import { assertCondition, formatErrorMessage } from '#base/errors';
import { isInsideDir } from '#base/fs';
import { isNonEmptyText } from '#base/guards';
import {
  isChildRole,
  type AgentDescriptor,
  type ChildRole,
  type DispatchHistoryKind,
  type DispatchPhase,
  type ImplementationEvidence,
  type RunRecord,
  type TaskSnapshot,
} from '#base/types';
import {
  formatDispatchMarker,
  getActiveCheckAttempt,
  getCurrentReviewerRun,
  getCurrentRunForRole,
  getStaleReviewTree,
  isDecisionPending,
  isDispatchPending,
  isMainReviewCurrent,
  isTerminalTask,
  verifyRunEvidence,
} from '#domain/gates';
import { getTaskWorkingRoot } from '#domain/paths';
import { applyTaskStageTransition } from '#domain/task-state-machine';
import { resolveVerificationBaseline } from '#domain/verification-baseline';
import { computeTreeHash } from '#git/client';
import type { AgentRuntimeHandle, AgentRuntimePort } from '#ports/agent-runtime';
import { loadTask, updateTaskInTransaction } from '#store/sqlite-store';

import { recoverCrashedChecks } from './check-service.ts';
import {
  assertConcurrencyAllowed,
  assertCurrentReworkReview,
  buildDispatchContextHash,
  buildEffectiveAgentName,
  DEFAULT_SESSION_OBSERVE_TIMEOUT_MILLISECONDS,
  resolveAgentRuntime,
  type DispatchContextOptions,
  type DispatchOptions,
  type DispatchResult,
  type ReconcileResult,
} from './dispatch-helpers.ts';
import { finishActiveRun, nudgeRunningAgent } from './dispatch-lifecycle.ts';
import { reconcilePendingDispatch, resolveUncertainDispatchByUser } from './dispatch-reconciler.ts';
import { createInitialModelEvidence } from './observation-service.ts';
import { assertMainSessionOwner } from './task-service.ts';

export type { DispatchContextOptions, DispatchOptions, DispatchResult, ReconcileResult };
export {
  finishActiveRun,
  nudgeRunningAgent,
  reconcilePendingDispatch,
  resolveUncertainDispatchByUser,
};

type ValidatedDispatchPlan = {
  task: TaskSnapshot;
  role: ChildRole;
  rework: boolean;
  resume: boolean;
  revalidate: boolean;
  reason: string;
  kind: DispatchHistoryKind;
  reworkReviewMode: 'independent' | 'main' | undefined;
  existing: RunRecord | undefined;
  reuseExisting: boolean;
  hasActiveRunForRole: boolean;
  nextGeneration: number;
  agent: AgentDescriptor;
  effectiveAgentName: string;
  operationId: string;
};

function validateDispatchPreconditions(
  contextOptions: DispatchContextOptions,
  options: DispatchOptions,
): ValidatedDispatchPlan {
  const { role, rework = false, resume = false, reason = '' } = options;
  assertCondition(isChildRole(role), 'invalid_role');
  assertCondition(!(rework && resume), 'cannot_rework_and_resume_together');
  if (rework || resume) {
    assertCondition(role === 'implementer', 'rework_or_resume_implementer_only');
    assertCondition(typeof reason === 'string' && reason.trim().length > 0, 'reason_required');
    assertCondition(
      reason.trim().length <= 2000,
      'reason_too_long: reason 不能超过 2000 字符，请将详细修复清单写入 plan.md 或 implementer-contract.md 后在此填写摘要',
    );
  }

  const task = loadTask(contextOptions.taskDir);
  assertMainSessionOwner(task, contextOptions.mainSessionId);
  assertCondition(!isTerminalTask(task), 'task_not_working');
  assertCondition(!isDispatchPending(task.entry.operation), 'dispatch_uncertain_do_not_retry');
  assertCondition(!getActiveCheckAttempt(task), 'check_active_or_uncertain');
  assertConcurrencyAllowed(task, role);
  assertCondition(!task.decisions.some(isDecisionPending), 'decisions_pending');

  const existing = getCurrentRunForRole(task, role);
  const replacement = task.entry.replacements[role];
  const hasActiveRunForRole = task.runs.some(
    (item) => item.role === role && item.status === 'running',
  );
  const revalidate =
    role === 'implementer' &&
    Boolean(task.entry.revalidation && existing?.runId === task.entry.revalidation.previousRunId);
  const reuseExisting = Boolean(
    existing && !hasActiveRunForRole && existing.status !== 'running' && !replacement,
  );

  if (resume) {
    assertCondition(existing, 'implementation_missing');
    assertCondition(existing.status !== 'running', 'implementation_run_still_active');
    const reviewerRun = getCurrentReviewerRun(task, existing);
    let reviewPassValid = false;
    if (reviewerRun && reviewerRun.status === 'done' && reviewerRun.verdict === 'pass') {
      try {
        verifyRunEvidence(task, reviewerRun, 'verify');
        reviewPassValid = true;
      } catch {
        reviewPassValid = false;
      }
    }
    assertCondition(!reviewPassValid, 'use_revalidate_for_passed_review');
    assertCondition(
      !(reviewerRun?.status === 'done' && reviewerRun.verdict === 'rework'),
      'use_workflow_rework_for_original_implementer',
    );
    let needsResume = existing.status !== 'done';
    if (!needsResume) {
      try {
        verifyRunEvidence(task, existing, 'verify');
      } catch {
        needsResume = true;
      }
    }
    assertCondition(needsResume, 'implementation_resume_not_needed');
    assertCondition(task.entry.reworks < task.policy.maxReworks, 'rework_limit_requires_user');
  }

  let reworkReviewMode: 'independent' | 'main' | undefined;
  if (role === 'reviewer' || rework) {
    const implementerRun = getCurrentRunForRole(task, 'implementer');
    assertCondition(implementerRun, 'implementation_missing');
    verifyRunEvidence(task, implementerRun, 'verify');
    if (rework) {
      reworkReviewMode = assertCurrentReworkReview(task);
      assertCondition(task.entry.reworks < task.policy.maxReworks, 'rework_limit_requires_user');
    }
  }

  if (role === 'reviewer') {
    const implementerRun = getCurrentRunForRole(task, 'implementer');
    const mainReview = task.entry.mainReview;
    const baseline = resolveVerificationBaseline(task);
    assertCondition(
      !(
        baseline.reviewRequirement === 'main_or_independent' &&
        mainReview?.verdict === 'pass' &&
        implementerRun &&
        isMainReviewCurrent(task, implementerRun, mainReview)
      ),
      'main_review_already_passed',
    );
  } else if (role === 'implementer' && !rework && !resume && !revalidate && !replacement) {
    assertCondition(!existing, 'use_workflow_rework_for_original_implementer');
  }

  if (role === 'reviewer' || role === 'implementer') {
    const stale = getStaleReviewTree(task);
    if (stale && !revalidate && !resume) {
      assertCondition(false, 'review_version_stale_use_revalidate');
    }
  }

  const agent = task.agents[role];
  assertCondition(
    Boolean(
      agent &&
      isNonEmptyText(agent.name, 100) &&
      isNonEmptyText(agent.provider, 300) &&
      isNonEmptyText(agent.model, 300) &&
      isNonEmptyText(agent.thinking, 300) &&
      isNonEmptyText(agent.contract, 1000),
    ),
    'agent_descriptor_missing',
  );
  assertCondition(/^[a-z][a-z0-9_-]{0,31}$/.test(agent!.name), 'agent_name_invalid');
  assertCondition(
    existsSync(agent!.contract) &&
      isInsideDir(realpathSync(task.taskDir), realpathSync(agent!.contract)) &&
      agent!.contract.endsWith('.md'),
    'contract_missing_or_outside_task',
  );
  assertCondition(
    Boolean(contextOptions.extensionPath),
    'workflow_extension_path_missing: 缺少 Pi 扩展入口路径，尚未创建子窗口',
  );

  let kind: DispatchHistoryKind = 'dispatch';
  if (resume) {
    kind = 'resume';
  } else if (rework) {
    kind = 'rework';
  } else if (revalidate) {
    kind = 'revalidation';
  }

  const nextGeneration = (existing?.generation ?? 0) + 1;
  const effectiveAgentName = buildEffectiveAgentName(
    agent!.name,
    nextGeneration,
    hasActiveRunForRole,
  );

  return {
    task,
    role,
    rework,
    resume,
    revalidate,
    reason,
    kind,
    reworkReviewMode,
    existing,
    reuseExisting,
    hasActiveRunForRole,
    nextGeneration,
    agent: agent!,
    effectiveAgentName,
    operationId: randomUUID(),
  };
}

function reserveDispatchOperation(
  plan: ValidatedDispatchPlan,
  contextOptions: DispatchContextOptions,
): void {
  const initialBindingHash = buildDispatchContextHash(plan.task);
  updateTaskInTransaction(plan.task.taskDir, (draft) => {
    assertMainSessionOwner(draft, contextOptions.mainSessionId);
    assertCondition(
      buildDispatchContextHash(draft) === initialBindingHash &&
        !isDispatchPending(draft.entry.operation),
      'dispatch_context_changed',
    );
    if (plan.revalidate) {
      assertCondition(
        computeTreeHash(getTaskWorkingRoot(draft), draft.base) === draft.entry.revalidation?.tree,
        'revalidation_version_changed',
      );
    }
    draft.entry.mainSessionId = contextOptions.mainSessionId;
    draft.entry.operation = {
      id: plan.operationId,
      role: plan.role,
      kind: plan.kind,
      status: 'preparing',
      phase: 'reserve',
      createdPane: false,
    };
  });
}

function updateDispatchOperation(
  taskDirectory: string,
  operationId: string,
  mainSessionId: string,
  mutator: (draft: TaskSnapshot) => void,
): void {
  updateTaskInTransaction(taskDirectory, (draft) => {
    assertMainSessionOwner(draft, mainSessionId);
    assertCondition(
      !isTerminalTask(draft) && draft.entry.operation?.id === operationId,
      'dispatch_cancelled_or_replaced',
    );
    mutator(draft);
  });
}

function setDispatchStep(
  taskDirectory: string,
  operationId: string,
  mainSessionId: string,
  phase: DispatchPhase,
): void {
  updateDispatchOperation(taskDirectory, operationId, mainSessionId, (draft) => {
    draft.entry.operation!.phase = phase;
  });
}

type PreparedAgentSession = {
  handle: AgentRuntimeHandle;
  sessionId: string;
  sessionFile: string;
  paneId: string;
  createdPaneId: string | undefined;
};

async function prepareAgentSession(
  runtime: AgentRuntimePort,
  plan: ValidatedDispatchPlan,
  contextOptions: DispatchContextOptions,
  onPaneCreated?: (paneId: string) => void,
): Promise<PreparedAgentSession> {
  const { task, role, existing, reuseExisting, operationId, agent, effectiveAgentName } = plan;
  setDispatchStep(task.taskDir, operationId, contextOptions.mainSessionId, 'list');
  const liveAgents = await runtime.listLiveAgents();

  if (reuseExisting && existing) {
    const registration = task.sessions.find((item) => item.sessionId === existing.sessionId);
    assertCondition(
      registration && registration.sessionFile === existing.sessionFile,
      'original_session_not_registered',
    );
    const paneId = existing.paneId ?? agent.pane;
    const handle: AgentRuntimeHandle = {
      agentName: existing.agentName ?? agent.name,
      paneId,
      sessionId: existing.sessionId,
      sessionFile: existing.sessionFile,
    };
    const presence = await runtime.inspectAgentStatus(handle);
    assertCondition(presence === 'idle', 'original_session_unavailable_no_replacement');
    assertCondition(
      paneId !== contextOptions.mainPane && existing.sessionFile !== contextOptions.mainSessionFile,
      'main_pane_cannot_be_child',
    );
    return {
      handle,
      sessionId: registration.sessionId,
      sessionFile: existing.sessionFile,
      paneId: paneId!,
      createdPaneId: undefined,
    };
  }

  setDispatchStep(task.taskDir, operationId, contextOptions.mainSessionId, 'create_pane');
  const knownPaneIds = new Set(
    liveAgents.map((item) => item.paneId).filter((item): item is string => Boolean(item)),
  );
  const newPaneId = await runtime.allocateWorkspacePane({
    taskId: task.id,
    role,
    repositoryRoot: getTaskWorkingRoot(task),
    mainPaneId: contextOptions.mainPane,
    knownPaneIds,
  });
  onPaneCreated?.(newPaneId);

  updateDispatchOperation(task.taskDir, operationId, contextOptions.mainSessionId, (draft) => {
    if (!plan.hasActiveRunForRole) {
      draft.agents[role]!.pane = newPaneId;
      draft.entry.panes[role] = { pane: newPaneId, operationId, created: true };
    }
    draft.entry.operation!.createdPane = true;
    draft.entry.operation!.createdPaneId = newPaneId;
  });

  const knownSessionIds = new Set(loadTask(task.taskDir).sessions.map((item) => item.sessionId));
  setDispatchStep(task.taskDir, operationId, contextOptions.mainSessionId, 'start_agent');

  const handle = await runtime.startAgentSession({
    agentName: effectiveAgentName,
    paneId: newPaneId,
    role,
    taskDirectory: task.taskDir,
    extensionPath: contextOptions.extensionPath!,
    profile: agent,
    timeoutMilliseconds:
      contextOptions.sessionObserveTimeoutMilliseconds ??
      DEFAULT_SESSION_OBSERVE_TIMEOUT_MILLISECONDS,
    knownSessionIds,
    isCancelled: () => {
      const latest = loadTask(task.taskDir);
      return isTerminalTask(latest) || latest.entry.operation?.id !== operationId;
    },
  });

  setDispatchStep(task.taskDir, operationId, contextOptions.mainSessionId, 'verify_owner');
  const latestTask = loadTask(task.taskDir);
  const sessionId =
    handle.sessionId ??
    latestTask.sessions.find(
      (item) =>
        item.role === role &&
        !knownSessionIds.has(item.sessionId) &&
        item.sessionFile === handle.sessionFile,
    )?.sessionId;
  const sessionFile = handle.sessionFile ?? '';
  assertCondition(Boolean(sessionId && sessionFile), 'observed_session_not_owned_by_started_agent');
  assertCondition(
    sessionId !== contextOptions.mainSessionId && sessionFile !== contextOptions.mainSessionFile,
    'main_session_cannot_be_child',
  );

  return {
    handle: { ...handle, sessionId: sessionId!, sessionFile, paneId: newPaneId },
    sessionId: sessionId!,
    sessionFile,
    paneId: newPaneId,
    createdPaneId: newPaneId,
  };
}

function commitRunAndLease(
  plan: ValidatedDispatchPlan,
  prepared: PreparedAgentSession,
  contextOptions: DispatchContextOptions,
): { runId: string; promptText: string } {
  const {
    task,
    role,
    rework,
    resume,
    revalidate,
    reason,
    kind,
    reworkReviewMode,
    operationId,
    agent,
    effectiveAgentName,
  } = plan;
  const reportPath = resolve(task.taskDir, `report-${operationId}.md`);
  const currentTree = computeTreeHash(getTaskWorkingRoot(task), task.base);
  if (revalidate) {
    assertCondition(currentTree === task.entry.revalidation?.tree, 'run_initial_tree_changed');
  }

  let reviewImplementationEvidence: ImplementationEvidence | undefined;
  let reviewedImplementationRunId: string | undefined;
  if (role === 'reviewer') {
    const latestTask = loadTask(task.taskDir);
    const implementerRun = getCurrentRunForRole(latestTask, 'implementer');
    assertCondition(implementerRun, 'implementation_missing');
    verifyRunEvidence(latestTask, implementerRun, 'verify', currentTree);
    reviewImplementationEvidence = implementerRun.implementationEvidence;
    reviewedImplementationRunId = implementerRun.runId;
  }

  const sessionBytes = existsSync(prepared.sessionFile)
    ? readFileSync(prepared.sessionFile)
    : Buffer.alloc(0);
  const runId = randomUUID();
  const now = getCurrentTimestamp();
  const incrementsReworks = rework || resume;

  updateDispatchOperation(task.taskDir, operationId, contextOptions.mainSessionId, (draft) => {
    const previousGeneration = getCurrentRunForRole(draft, role)?.generation ?? 0;
    const newRun: RunRecord = {
      runId,
      role,
      generation: previousGeneration + 1,
      status: 'running',
      phase: role,
      reason: (() => {
        if (resume) {
          return 'implementation_resume';
        }
        if (rework) {
          return 'review_rework';
        }
        return 'delegated_task';
      })(),
      thinking: agent.thinking,
      sessionId: prepared.sessionId,
      sessionFile: prepared.sessionFile,
      offsetBytes: sessionBytes.length,
      prefixHash: hashBytes(sessionBytes),
      reportPath,
      paneId: prepared.paneId,
      agentName: effectiveAgentName,
      initialTree: currentTree,
      ...(reviewedImplementationRunId ? { implementationRunId: reviewedImplementationRunId } : {}),
      ...(reviewImplementationEvidence
        ? { implementationEvidence: reviewImplementationEvidence }
        : {}),
      modelEvidence: createInitialModelEvidence({
        runId,
        sessionId: prepared.sessionId,
        expectedResponseModel: agent.expectedResponseModel ?? null,
        family: agent.family,
      }),
      startedAt: now,
    };
    draft.runs.push(newRun);
    applyTaskStageTransition(draft, { type: 'dispatch_started', role });
    if (role === 'implementer') {
      draft.writer = {
        role: 'implementer',
        sessionId: prepared.sessionId,
        runId,
        acquiredAt: now,
      };
    }
    if (draft.entry.replacements[role]) {
      delete draft.entry.replacements[role];
    }
    if (incrementsReworks) {
      draft.entry.reworks += 1;
    }
    draft.entry.operation = {
      id: operationId,
      role,
      kind,
      status: 'sending',
      phase: 'send_prompt',
      runId,
      incrementedReworks: incrementsReworks,
      createdPane: Boolean(prepared.createdPaneId),
    };
    draft.history.push({
      kind,
      operationId,
      role,
      runId,
      sessionId: prepared.sessionId,
      payload: { reportPath, reason: reason || undefined },
      createdAt: now,
    });
  });

  const promptText = [
    `${formatDispatchMarker(operationId, runId)} 读取任务单 ${agent.contract} 和 task.json；Run ID: ${runId}；报告路径（本轮唯一可写的任务文件）：${reportPath}。`,
    rework
      ? `原会话返修原因：${reason}；${reworkReviewMode === 'independent' ? '请先看独立审查报告。' : '请按主会话审查的返修意见处理。'}`
      : '',
    resume ? `继续原实施原因：${reason}；不要覆盖或还原外部改动。` : '',
    revalidate ? '请按用户确认的当前代码版本重新跑检查并提交实施结果，不要还原外部改动。' : '',
    '本轮完成后调用 workflow_finish，成功后立即结束回复，不要继续调用工具。',
  ]
    .filter(Boolean)
    .join('');

  return { runId, promptText };
}

async function deliverPromptWithRecovery(
  runtime: AgentRuntimePort,
  plan: ValidatedDispatchPlan,
  prepared: PreparedAgentSession,
  promptText: string,
  contextOptions: DispatchContextOptions,
): Promise<void> {
  await runtime.sendPrompt(prepared.handle, promptText);
  updateDispatchOperation(
    plan.task.taskDir,
    plan.operationId,
    contextOptions.mainSessionId,
    (draft) => {
      draft.entry.operation!.status = 'sent';
    },
  );
}

async function compensateFailedDispatch(
  runtime: AgentRuntimePort,
  plan: ValidatedDispatchPlan,
  createdPaneId: string | undefined,
  contextOptions: DispatchContextOptions,
  error: unknown,
): Promise<void> {
  const message = formatErrorMessage(error);
  const currentTask = loadTask(plan.task.taskDir);
  const operation = currentTask.entry.operation;
  if (!operation || operation.id !== plan.operationId || !isDispatchPending(operation)) {
    return;
  }
  if (operation.phase !== 'send_prompt') {
    if (createdPaneId) {
      await runtime.closePaneIfUnused({
        paneId: createdPaneId,
        mainPaneId: contextOptions.mainPane,
        allowEmptyOrphan: true,
      });
    }
    try {
      updateTaskInTransaction(plan.task.taskDir, (draft) => {
        if (draft.entry.operation?.id === plan.operationId) {
          const now = getCurrentTimestamp();
          draft.entry.operation.status = 'aborted_no_prompt_sent';
          draft.entry.operation.error = message;
          draft.entry.operation.resolvedBy = 'no_prompt_sent';
          draft.entry.operation.resolvedAt = now;
        }
        if (draft.entry.panes[plan.role]?.operationId === plan.operationId) {
          draft.entry.panes[plan.role]!.closed = true;
        }
      });
    } catch {
      // 尽力记录状态，保留原始错误。
    }
    return;
  }

  try {
    updateTaskInTransaction(plan.task.taskDir, (draft) => {
      if (draft.entry.operation?.id === plan.operationId) {
        draft.entry.operation.status = 'uncertain';
        draft.entry.operation.error = message;
      }
    });
  } catch {
    // 尽力记录状态，保留原始错误。
  }
}

export async function runDispatchFlow(
  contextOptions: DispatchContextOptions,
  options: DispatchOptions,
): Promise<DispatchResult> {
  recoverCrashedChecks(contextOptions.taskDir);
  await reconcilePendingDispatch(contextOptions);

  const plan = validateDispatchPreconditions(contextOptions, options);
  const runtime = resolveAgentRuntime(contextOptions);
  reserveDispatchOperation(plan, contextOptions);

  let createdPaneId: string | undefined;
  try {
    const prepared = await prepareAgentSession(runtime, plan, contextOptions, (paneId) => {
      createdPaneId = paneId;
    });
    createdPaneId = prepared.createdPaneId;
    const { runId, promptText } = commitRunAndLease(plan, prepared, contextOptions);
    await deliverPromptWithRecovery(runtime, plan, prepared, promptText, contextOptions);

    return {
      status: 'dispatched',
      role: plan.role,
      runId,
      sessionFile: prepared.sessionFile,
      reportPath: resolve(plan.task.taskDir, `report-${plan.operationId}.md`),
      next: '请用一句简短中文告诉用户已派发，然后结束当前回复，不要继续调用工具。',
    };
  } catch (error) {
    await compensateFailedDispatch(runtime, plan, createdPaneId, contextOptions, error);
    throw error;
  }
}

export async function dispatchRole(
  contextOptions: DispatchContextOptions,
  options: DispatchOptions,
): Promise<DispatchResult> {
  return runDispatchFlow(contextOptions, options);
}
