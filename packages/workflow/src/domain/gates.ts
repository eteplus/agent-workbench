import { existsSync, readFileSync, statSync } from 'node:fs';

import { hashBytes } from '#base/crypto';
import { assertCondition } from '#base/errors';
import type {
  CheckAttemptRecord,
  DecisionRecord,
  DispatchOperation,
  MainReviewRecord,
  RunRecord,
  TaskSnapshot,
} from '#base/types';
import { computeTreeHash, isSameGitState, readGitState } from '#git/client';

import {
  assertImplementationEvidenceCurrent,
  checkImplementationEvidence,
  isImplementationEvidenceScopeStale,
} from './implementation-evidence.ts';
import { getTaskWorkingRoot } from './paths.ts';
import { getLatestCheckByName, isKnownModelName } from './profile.ts';
import {
  assertBaselineSatisfied,
  evaluateVerificationBaseline,
  type BaselineEvaluation,
  type RunIntegrityFact,
} from './verification-baseline.ts';

export function isDispatchPending(operation?: DispatchOperation | null): boolean {
  return Boolean(operation && ['preparing', 'sending', 'uncertain'].includes(operation.status));
}

export function isDecisionPending(decision: DecisionRecord): boolean {
  return decision.status === 'proposed' || decision.status === 'rejected';
}

export function formatDispatchMarker(operationId: string, runId: string): string {
  return `[workflow-dispatch:${operationId}:${runId}]`;
}

export function isDispatchReceipt(entry: unknown, marker: string): boolean {
  if (!entry || typeof entry !== 'object') {
    return false;
  }
  const record = entry as {
    type?: unknown;
    message?: { role?: unknown; content?: unknown };
  };
  if (record.type !== 'message' || record.message?.role !== 'user') {
    return false;
  }
  const content = record.message.content;
  const first: unknown = Array.isArray(content) ? content[0] : content;
  let text: unknown = null;
  if (typeof first === 'string') {
    text = first;
  } else if (
    first &&
    typeof first === 'object' &&
    'type' in first &&
    (first as { type?: unknown }).type === 'text' &&
    'text' in first
  ) {
    text = (first as { text?: unknown }).text;
  }
  return typeof text === 'string' && (text === marker || text.startsWith(`${marker} `));
}

export function getCurrentRunForRole(
  task: TaskSnapshot,
  role: RunRecord['role'],
): RunRecord | undefined {
  let latest: RunRecord | undefined;
  for (const item of task.runs) {
    if (item.role !== role) {
      continue;
    }
    if (
      !latest ||
      item.generation > latest.generation ||
      (item.generation === latest.generation && item.startedAt > latest.startedAt)
    ) {
      latest = item;
    }
  }
  return latest;
}

// 仅当独立审查轮次针对当前实施轮次时，才算作当前有效的独立审查。
export function getCurrentReviewerRun(
  task: TaskSnapshot,
  implementerRun: RunRecord | undefined,
): RunRecord | undefined {
  if (!implementerRun) {
    return undefined;
  }
  const reviewerRun = getCurrentRunForRole(task, 'reviewer');
  if (!reviewerRun || reviewerRun.implementationRunId !== implementerRun.runId) {
    return undefined;
  }
  return reviewerRun;
}

export function isTerminalTask(task: TaskSnapshot): boolean {
  return (
    task.stage === 'delivered' ||
    task.stage === 'stopped' ||
    Boolean(task.entry.deliveredAt) ||
    task.status === 'blocked' ||
    task.status === 'failed' ||
    task.status === 'cancelled'
  );
}

export function getActiveCheckAttempt(task: TaskSnapshot): CheckAttemptRecord | undefined {
  return task.checkAttempts.find((item) => item.isActive);
}

function inspectRunIntegrity(
  task: TaskSnapshot,
  run: RunRecord,
  mode: 'verify' | 'review' | 'terminal',
): RunIntegrityFact {
  let reportValid = true;
  let reportError: string | undefined;
  if (run.status !== 'cancelled' && !existsSync(run.reportPath)) {
    reportValid = false;
    reportError = 'report_missing';
  }

  let sessionValid = true;
  let sessionError: string | undefined;
  const sessionExists = existsSync(run.sessionFile);
  if (run.status !== 'cancelled' || sessionExists) {
    if (!sessionExists) {
      sessionValid = false;
      sessionError = 'session_missing';
    } else if (statSync(run.sessionFile).size < run.offsetBytes) {
      sessionValid = false;
      sessionError = 'session_replaced_or_truncated';
    }
  }

  let implementationEvidenceValid = true;
  let implementationEvidenceError: string | undefined;
  if (mode !== 'terminal' && run.implementationEvidence) {
    if (
      isImplementationEvidenceScopeStale(run.implementationEvidence, {
        base: task.base,
        baselineDigest: task.baseline?.digest,
        allowedPaths: task.allowedPaths,
      })
    ) {
      implementationEvidenceValid = false;
      implementationEvidenceError = 'implementation_evidence_scope_stale';
    } else {
      try {
        assertImplementationEvidenceCurrent(run.implementationEvidence);
      } catch (error) {
        implementationEvidenceValid = false;
        implementationEvidenceError =
          error instanceof Error ? error.message : 'implementation_evidence_changed';
      }
    }
  }

  return {
    reportValid,
    reportError,
    sessionValid,
    sessionError,
    implementationEvidenceValid,
    implementationEvidenceError,
  };
}

export function verifyRunEvidence(
  task: TaskSnapshot,
  run: RunRecord,
  mode: 'verify' | 'review' | 'terminal' = 'verify',
  precomputedTree?: string,
): void {
  if (mode === 'terminal') {
    assertCondition(run.status !== 'running', 'run_not_stopped');
  } else {
    assertCondition(run.status === 'done', `run_not_done:${run.status}`);
  }
  if (mode === 'review') {
    assertCondition(run.role === 'reviewer' && run.verdict === 'pass', 'review_not_pass');
  }
  const fact = inspectRunIntegrity(task, run, mode);
  assertCondition(fact.reportValid, fact.reportError ?? 'report_missing');
  assertCondition(fact.sessionValid, fact.sessionError ?? 'session_missing');

  if (mode !== 'terminal') {
    if (run.implementationEvidence) {
      assertCondition(
        fact.implementationEvidenceValid,
        fact.implementationEvidenceError ?? 'implementation_evidence_changed',
      );
    } else {
      const currentTree = precomputedTree ?? computeTreeHash(getTaskWorkingRoot(task), task.base);
      assertCondition(run.tree === currentTree, 'result_tree_stale');
    }
  }
}

export function verifyModelEvidence(run: RunRecord): void {
  const evidence = run.modelEvidence;
  assertCondition(
    Boolean(evidence && evidence.frozen && evidence.valid),
    `model_evidence_invalid:${run.role}`,
  );
  assertCondition(
    evidence!.models.length === 1 && isKnownModelName(evidence!.models[0]),
    `model_evidence_unknown_or_mixed:${run.role}`,
  );
}

export function verifyModelIndependence(
  task: TaskSnapshot,
  implementerRun: RunRecord,
  reviewerRun: RunRecord,
): void {
  verifyModelEvidence(implementerRun);
  verifyModelEvidence(reviewerRun);
  const implementerModel = implementerRun.modelEvidence!.models[0];
  const reviewerModel = reviewerRun.modelEvidence!.models[0];
  assertCondition(implementerModel !== reviewerModel, 'cross_family_review_same_model');
  const implementerFamily = (
    implementerRun.modelEvidence!.family ??
    task.agents.implementer?.family ??
    ''
  ).toLowerCase();
  const reviewerFamily = (
    reviewerRun.modelEvidence!.family ??
    task.agents.reviewer?.family ??
    ''
  ).toLowerCase();
  assertCondition(
    isKnownModelName(implementerFamily) &&
      isKnownModelName(reviewerFamily) &&
      implementerFamily !== reviewerFamily,
    'cross_family_review_same_family',
  );
}

export function isMainReviewCurrent(
  task: TaskSnapshot,
  implementerRun: RunRecord,
  mainReview: MainReviewRecord,
  precomputedTree?: string,
): boolean {
  if (mainReview.implementationRunId !== implementerRun.runId) {
    return false;
  }
  if (!existsSync(mainReview.diffPatch)) {
    return false;
  }
  if (hashBytes(readFileSync(mainReview.diffPatch)) !== mainReview.diffSha256) {
    return false;
  }
  if (implementerRun.implementationEvidence) {
    if (
      isImplementationEvidenceScopeStale(implementerRun.implementationEvidence, {
        base: task.base,
        baselineDigest: task.baseline?.digest,
        allowedPaths: task.allowedPaths,
      })
    ) {
      return false;
    }
    try {
      return checkImplementationEvidence(implementerRun.implementationEvidence).valid;
    } catch {
      return false;
    }
  }
  const currentTree = precomputedTree ?? computeTreeHash(getTaskWorkingRoot(task), task.base);
  return mainReview.tree === currentTree;
}

export function getStaleReviewTree(task: TaskSnapshot, precomputedTree?: string): string | null {
  if (isTerminalTask(task)) {
    return null;
  }
  const implementerRun = getCurrentRunForRole(task, 'implementer');
  const reviewerRun = getCurrentReviewerRun(task, implementerRun);
  const mainReview = task.entry.mainReview;

  let reviewedTree: string | undefined;
  let evidence = reviewerRun?.implementationEvidence;

  if (reviewerRun) {
    if (reviewerRun.status !== 'done' || reviewerRun.verdict !== 'pass' || !reviewerRun.tree) {
      return null;
    }
    reviewedTree = reviewerRun.tree;
  } else if (
    mainReview &&
    mainReview.verdict === 'pass' &&
    implementerRun &&
    mainReview.implementationRunId === implementerRun.runId
  ) {
    reviewedTree = mainReview.tree;
    evidence = implementerRun.implementationEvidence;
  } else {
    return null;
  }

  const currentTree = precomputedTree ?? computeTreeHash(getTaskWorkingRoot(task), task.base);
  let stale: string | null = null;
  if (evidence) {
    try {
      if (
        isImplementationEvidenceScopeStale(evidence, {
          base: task.base,
          baselineDigest: task.baseline?.digest,
          allowedPaths: task.allowedPaths,
        })
      ) {
        stale = reviewedTree;
      } else {
        stale = checkImplementationEvidence(evidence).valid ? null : reviewedTree;
      }
    } catch {
      stale = reviewedTree;
    }
  } else {
    stale = currentTree === reviewedTree ? null : reviewedTree;
  }

  if (task.stage === 'awaiting_approval' || task.status === 'ready') {
    return stale;
  }
  const revalidation = task.entry.revalidation;
  if (
    task.status === 'working' &&
    revalidation &&
    implementerRun?.runId === revalidation.previousRunId
  ) {
    return currentTree === revalidation.tree ? null : reviewedTree;
  }
  return stale;
}

export function evaluateTaskBaseline(
  task: TaskSnapshot,
  precomputedTree?: string,
): BaselineEvaluation {
  const workingRoot = getTaskWorkingRoot(task);
  const currentTreeHash = precomputedTree ?? computeTreeHash(workingRoot, task.base);
  const implementerRun = getCurrentRunForRole(task, 'implementer');
  const reviewerRun = getCurrentReviewerRun(task, implementerRun);
  const latestChecks = getLatestCheckByName(task.checkAttempts);

  const checkLogDigestsValid: Record<string, boolean> = {};
  for (const [name, attempt] of Object.entries(latestChecks)) {
    checkLogDigestsValid[name] = Boolean(
      attempt.logPath &&
      existsSync(attempt.logPath) &&
      attempt.logDigest &&
      hashBytes(readFileSync(attempt.logPath)) === attempt.logDigest,
    );
  }

  const runIntegrity: Record<string, RunIntegrityFact> = {};
  if (implementerRun) {
    runIntegrity[implementerRun.runId] = inspectRunIntegrity(task, implementerRun, 'verify');
  }
  if (reviewerRun) {
    runIntegrity[reviewerRun.runId] = inspectRunIntegrity(task, reviewerRun, 'review');
  }

  const mainReview = task.entry.mainReview;
  const mainReviewDiffValid = Boolean(
    implementerRun &&
    mainReview &&
    isMainReviewCurrent(task, implementerRun, mainReview, currentTreeHash),
  );

  let currentGitState = null;
  try {
    currentGitState = readGitState(workingRoot);
  } catch {
    currentGitState = null;
  }

  return evaluateVerificationBaseline({
    task,
    currentTreeHash,
    currentGitState,
    implementerRun,
    reviewerRun,
    latestChecks,
    checkLogDigestsValid,
    runIntegrity,
    mainReviewDiffValid,
    isSameGitState,
    isKnownModelName,
    isDecisionPending,
    isDispatchPending,
    activeCheckAttempt: getActiveCheckAttempt(task),
  });
}

export type TaskCheckResult = {
  mode: 'technical' | 'final' | 'cleanup';
  tree: string;
  reviewMode?: 'independent' | 'main';
  reviewId?: string;
};

export function checkTaskGate(
  task: TaskSnapshot,
  mode: 'technical' | 'final' | 'cleanup',
  precomputedTree?: string,
): TaskCheckResult {
  const currentTree = precomputedTree ?? computeTreeHash(getTaskWorkingRoot(task), task.base);

  if (mode === 'cleanup') {
    assertCondition(isTerminalTask(task), 'task_not_terminal');
    assertCondition(!isDispatchPending(task.entry.operation), 'dispatch_uncertain_do_not_retry');
    assertCondition(!task.runs.some((run) => run.status === 'running'), 'run_not_stopped');
    for (const run of task.runs) {
      verifyRunEvidence(task, run, 'terminal', currentTree);
    }
    return { mode, tree: currentTree };
  }

  const evaluation = evaluateTaskBaseline(task, currentTree);
  return assertBaselineSatisfied(evaluation, mode);
}
