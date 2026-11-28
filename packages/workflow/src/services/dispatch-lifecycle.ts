import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { readPiTranscriptEntries } from '#adapters/pi-herdr/pi-herdr-runtime';
import { getCurrentTimestamp } from '#base/clock';
import { hashBytes } from '#base/crypto';
import { assertCondition } from '#base/errors';
import { isNonEmptyText } from '#base/guards';
import {
  isChildRole,
  type ChildRole,
  type ImplementationEvidence,
  type RunTerminalStatus,
  type RunVerdict,
} from '#base/types';
import { getCurrentRunForRole } from '#domain/gates';
import {
  assertImplementationEvidenceCurrent,
  buildImplementationEvidence,
  isValidImplementationEvidence,
} from '#domain/implementation-evidence';
import { getTaskWorkingRoot } from '#domain/paths';
import { applyTaskStageTransition } from '#domain/task-state-machine';
import { computeTreeHash } from '#git/client';
import type { AgentRuntimeHandle } from '#ports/agent-runtime';
import { loadTask, updateTaskInTransaction } from '#store/sqlite-store';

import { resolveAgentRuntime, type DispatchContextOptions } from './dispatch-helpers.ts';
import { freezeRunModelEvidence } from './observation-service.ts';
import { assertMainSessionOwner } from './task-service.ts';

export async function nudgeRunningAgent(
  contextOptions: DispatchContextOptions,
  role: ChildRole,
  message: string,
  runId?: string,
): Promise<{ status: 'nudged'; role: ChildRole; runId: string; count: number }> {
  assertCondition(isChildRole(role), 'invalid_role');
  assertCondition(isNonEmptyText(message, 1000), 'nudge_message_required');
  const task = loadTask(contextOptions.taskDir);
  assertMainSessionOwner(task, contextOptions.mainSessionId);
  const run = runId
    ? task.runs.find((item) => item.runId === runId && item.role === role)
    : getCurrentRunForRole(task, role);
  assertCondition(run && run.status === 'running', 'no_running_agent_to_nudge');

  const agent = task.agents[role];
  const paneId = run.paneId ?? agent?.pane;
  const agentName = run.agentName ?? agent?.name;
  assertCondition(agentName && paneId, 'agent_descriptor_missing');

  const runtime = resolveAgentRuntime(contextOptions);
  const handle: AgentRuntimeHandle = {
    agentName,
    paneId,
    sessionId: run.sessionId,
    sessionFile: run.sessionFile,
  };
  const presence = await runtime.inspectAgentStatus(handle);
  assertCondition(presence === 'idle' || presence === 'busy', 'nudge_agent_not_verified');

  const usedBefore = task.entry.nudges[run.runId] ?? 0;
  assertCondition(usedBefore < 2, 'nudge_limit_reached: 每轮最多提醒 2 次');
  const nextAttempt = usedBefore + 1;

  await runtime.sendPrompt(
    handle,
    `[workflow-nudge:${run.runId}:${nextAttempt}] ${message.trim()} 完成后请调用 workflow_finish。`,
  );

  const { result: nextCount } = updateTaskInTransaction(task.taskDir, (draft) => {
    assertMainSessionOwner(draft, contextOptions.mainSessionId);
    const active = draft.runs.find((item) => item.runId === run.runId && item.status === 'running');
    assertCondition(active, 'no_running_agent_to_nudge');
    const used = draft.entry.nudges[run.runId] ?? 0;
    assertCondition(used < 2, 'nudge_limit_reached: 每轮最多提醒 2 次');
    draft.entry.nudges[run.runId] = used + 1;
    draft.history.push({
      kind: 'agent_nudged',
      role,
      runId: run.runId,
      sessionId: contextOptions.mainSessionId,
      payload: { count: used + 1, message: message.trim() },
      createdAt: getCurrentTimestamp(),
    });
    return used + 1;
  });

  return { status: 'nudged', role, runId: run.runId, count: nextCount };
}

export function finishActiveRun(params: {
  taskDir: string;
  role: ChildRole;
  sessionId: string;
  sessionFile: string;
  status: RunTerminalStatus;
  verdict: RunVerdict;
  reason: string;
}): {
  status: RunTerminalStatus;
  runId: string;
  reportPath: string;
  writeLease: 'released';
} {
  assertCondition(isChildRole(params.role), 'invalid_role');
  assertCondition(
    ['done', 'partial', 'blocked', 'failed'].includes(params.status) &&
      isNonEmptyText(params.reason, 4000),
    'finish_arguments',
  );
  assertCondition(
    params.role === 'reviewer'
      ? ['pass', 'rework', 'fail', 'human'].includes(params.verdict)
      : params.verdict === 'na',
    'bad_verdict',
  );

  const task = loadTask(params.taskDir);
  const run = task.runs.find(
    (item) =>
      item.role === params.role &&
      item.status === 'running' &&
      item.sessionId === params.sessionId &&
      resolve(item.sessionFile) === resolve(params.sessionFile),
  );
  assertCondition(run, 'finish_wrong_session');

  assertCondition(existsSync(run.reportPath), 'report_missing');
  const reportBytes = readFileSync(run.reportPath);
  const reportLines = reportBytes.toString('utf8').split('\n');
  assertCondition(
    reportLines.includes(`Run ID: ${run.runId}`),
    `report_run_id_missing: 报告里必须单独一行写明 "Run ID: ${run.runId}"`,
  );
  if (params.role === 'reviewer') {
    assertCondition(
      reportLines.includes(`Review Verdict: ${params.verdict}`),
      'report_verdict_mismatch',
    );
  }

  assertCondition(existsSync(run.sessionFile), 'session_missing');
  const sessionBytes = readFileSync(run.sessionFile);
  assertCondition(sessionBytes.length >= run.offsetBytes, 'session_replaced_or_truncated');
  const events = readPiTranscriptEntries(run.sessionFile, run.offsetBytes) as {
    type?: string;
    message?: { role?: string; content?: unknown };
  }[];
  const promptIndex = events.findIndex(
    (entry) =>
      entry.type === 'message' &&
      entry.message?.role === 'user' &&
      JSON.stringify(entry.message.content).includes(run.runId),
  );
  assertCondition(
    promptIndex >= 0 &&
      events
        .slice(promptIndex + 1)
        .some((entry) => entry.type === 'message' && entry.message?.role === 'assistant'),
    'no_current_run_messages',
  );

  const workingRoot = getTaskWorkingRoot(task);
  const currentTree = computeTreeHash(workingRoot, task.base);
  let implementationEvidence: ImplementationEvidence | undefined;
  if (params.role === 'implementer') {
    assertCondition(task.baseline !== null, 'task_baseline_missing');
    implementationEvidence = buildImplementationEvidence({
      repo: workingRoot,
      base: task.base,
      allowedPaths: task.allowedPaths,
      baselineManifest: task.baseline.manifestPath,
      baselineDigest: task.baseline.digest,
      status: params.status,
    });
    assertCondition(
      isValidImplementationEvidence(implementationEvidence),
      'implementation_evidence_invalid',
    );
  }

  if (params.role === 'reviewer' && !(params.status === 'blocked' && params.verdict === 'human')) {
    if (run.implementationEvidence) {
      assertImplementationEvidenceCurrent(run.implementationEvidence);
    } else {
      assertCondition(currentTree === run.initialTree, 'code_changed_during_review');
    }
  }

  const reportDigest = hashBytes(reportBytes);
  const sessionDigest = hashBytes(sessionBytes);
  const finishedAt = getCurrentTimestamp();

  updateTaskInTransaction(task.taskDir, (draft) => {
    const target = draft.runs.find((item) => item.runId === run.runId && item.status === 'running');
    assertCondition(target, 'old_or_inactive_run');
    target.status = params.status;
    target.verdict = params.verdict;
    target.resultReason = params.reason.trim();
    target.tree = currentTree;
    if (implementationEvidence) {
      target.implementationEvidence = implementationEvidence;
    }
    target.reportDigest = reportDigest;
    target.sessionLength = sessionBytes.length;
    target.sessionDigest = sessionDigest;
    target.finishedAt = finishedAt;
    freezeRunModelEvidence(draft, target);
    if (draft.writer?.runId === target.runId) {
      draft.writer = null;
    }
    if (params.role === 'implementer') {
      applyTaskStageTransition(draft, { type: 'implementation_finished', status: params.status });
    } else if (params.role === 'reviewer' && params.status === 'done' && params.verdict !== 'na') {
      applyTaskStageTransition(draft, { type: 'review_recorded', verdict: params.verdict });
    }
    // 新一轮实施顺利完成后，清理已完成的重验标记，进入正常审查阶段。
    if (
      params.role === 'implementer' &&
      params.status === 'done' &&
      draft.entry.revalidation &&
      target.runId !== draft.entry.revalidation.previousRunId
    ) {
      draft.entry.revalidation = null;
    }
    draft.history.push({
      kind: 'run_finished',
      role: params.role,
      runId: target.runId,
      sessionId: params.sessionId,
      payload: {
        status: params.status,
        verdict: params.verdict,
        tree: currentTree,
      },
      createdAt: finishedAt,
    });
  });

  return {
    status: params.status,
    runId: run.runId,
    reportPath: run.reportPath,
    writeLease: 'released',
  };
}
