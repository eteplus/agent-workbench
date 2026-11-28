import { WorkflowError } from '#base/errors';
import type {
  CheckAttemptRecord,
  DecisionRecord,
  DeliveryPolicy,
  DispatchOperation,
  GitState,
  MainReviewRecord,
  RunRecord,
  TaskSnapshot,
  VerificationBaseline,
} from '#base/types';

export type BaselineBlockerScope =
  | 'precondition'
  | 'implementation'
  | 'checks'
  | 'review'
  | 'approval';

export type BaselineBlocker = {
  code: string;
  scope: BaselineBlockerScope;
  message: string;
  metadata?: Record<string, unknown>;
};

export type RunIntegrityFact = {
  reportValid: boolean;
  reportError?: string;
  sessionValid: boolean;
  sessionError?: string;
  implementationEvidenceValid: boolean;
  implementationEvidenceError?: string;
};

export type BaselineEvaluationInput = {
  task: TaskSnapshot;
  currentTreeHash: string;
  currentGitState: GitState | null;
  implementerRun: RunRecord | undefined;
  reviewerRun: RunRecord | undefined;
  latestChecks: Record<string, CheckAttemptRecord>;
  checkLogDigestsValid: Record<string, boolean>;
  runIntegrity: Record<string, RunIntegrityFact>;
  mainReviewDiffValid: boolean;
  isSameGitState: (left: unknown, right: unknown) => boolean;
  isKnownModelName: (value: unknown) => value is string;
  isDecisionPending: (decision: DecisionRecord) => boolean;
  isDispatchPending: (operation?: DispatchOperation | null) => boolean;
  activeCheckAttempt: CheckAttemptRecord | undefined;
};

export type BaselineEvaluation = {
  treeHash: string;
  baseline: VerificationBaseline;
  deliveryPolicy: DeliveryPolicy;
  technicalPassed: boolean;
  approvalSatisfied: boolean;
  readyForDelivery: boolean;
  reviewMode: 'independent' | 'main' | null;
  reviewId: string | null;
  blockers: BaselineBlocker[];
};

export function resolveVerificationBaseline(task: TaskSnapshot): VerificationBaseline {
  if (task.policy.verificationBaseline) {
    return task.policy.verificationBaseline;
  }
  return {
    requiredChecks: '*',
    reviewRequirement: task.policy.requireCrossFamilyReview
      ? 'cross_family_independent'
      : 'main_or_independent',
  };
}

export function resolveDeliveryPolicy(task: TaskSnapshot): DeliveryPolicy {
  if (task.policy.delivery) {
    return {
      action: task.policy.delivery.action,
      requireUserApproval: task.policy.delivery.requireUserApproval,
      protectedBranches: task.policy.delivery.protectedBranches,
      remoteName: task.policy.delivery.remoteName ?? 'origin',
      commitMessageTemplate: task.policy.delivery.commitMessageTemplate,
    };
  }
  return {
    action: 'local_only',
    requireUserApproval: true,
    protectedBranches: ['main', 'master'],
    remoteName: 'origin',
  };
}

function pushRunEvidenceBlockers(
  blockers: BaselineBlocker[],
  scope: 'implementation' | 'review',
  run: RunRecord,
  currentTreeHash: string,
  fact: RunIntegrityFact | undefined,
  mode: 'verify' | 'review',
): void {
  if (run.status !== 'done') {
    blockers.push({
      code: `run_not_done:${run.status}`,
      scope,
      message: `轮次状态未完成：${run.status}`,
    });
    return;
  }
  if (mode === 'review' && (run.role !== 'reviewer' || run.verdict !== 'pass')) {
    blockers.push({
      code: 'review_not_pass',
      scope,
      message: '独立审查未通过',
    });
    return;
  }
  if (!fact?.reportValid) {
    blockers.push({
      code: fact?.reportError ?? 'report_missing',
      scope,
      message: '执行报告缺失或内容已变化',
    });
    return;
  }
  if (!fact.sessionValid) {
    blockers.push({
      code: fact.sessionError ?? 'session_missing',
      scope,
      message: '会话日志校验失败',
    });
    return;
  }
  if (run.implementationEvidence) {
    if (!fact.implementationEvidenceValid) {
      blockers.push({
        code: fact.implementationEvidenceError ?? 'implementation_evidence_changed',
        scope,
        message: fact.implementationEvidenceError ?? '交付文件证据失效',
      });
    }
  } else if (run.tree !== currentTreeHash) {
    blockers.push({
      code: 'result_tree_stale',
      scope,
      message: '工作区代码相对本轮结果已发生变化',
    });
  }
}

function pushModelEvidenceBlockers(
  blockers: BaselineBlocker[],
  scope: 'implementation' | 'review',
  run: RunRecord,
  isKnownModelName: (value: unknown) => value is string,
): void {
  const evidence = run.modelEvidence;
  if (!evidence || !evidence.frozen || !evidence.valid) {
    blockers.push({
      code: `model_evidence_invalid:${run.role}`,
      scope,
      message: `模型响应证据无效（${run.role}）`,
    });
    return;
  }
  if (evidence.models.length !== 1 || !isKnownModelName(evidence.models[0])) {
    blockers.push({
      code: `model_evidence_unknown_or_mixed:${run.role}`,
      scope,
      message: `模型响应未知或混用（${run.role}）`,
    });
  }
}

function pushCrossFamilyBlockers(
  blockers: BaselineBlocker[],
  task: TaskSnapshot,
  implementerRun: RunRecord,
  reviewerRun: RunRecord,
  isKnownModelName: (value: unknown) => value is string,
): void {
  const implementerModel = implementerRun.modelEvidence?.models[0];
  const reviewerModel = reviewerRun.modelEvidence?.models[0];
  if (!implementerModel || !reviewerModel || implementerModel === reviewerModel) {
    blockers.push({
      code: 'cross_family_review_same_model',
      scope: 'review',
      message: '跨模型家族审查不能使用相同模型',
    });
    return;
  }
  const implementerFamily = (
    implementerRun.modelEvidence?.family ??
    task.agents.implementer?.family ??
    ''
  ).toLowerCase();
  const reviewerFamily = (
    reviewerRun.modelEvidence?.family ??
    task.agents.reviewer?.family ??
    ''
  ).toLowerCase();
  if (
    !isKnownModelName(implementerFamily) ||
    !isKnownModelName(reviewerFamily) ||
    implementerFamily === reviewerFamily
  ) {
    blockers.push({
      code: 'cross_family_review_same_family',
      scope: 'review',
      message: '跨模型家族审查要求 implementer 和 reviewer 属于不同模型家族',
    });
  }
}

function resolveRequiredCheckNames(baseline: VerificationBaseline, task: TaskSnapshot): string[] {
  if (baseline.requiredChecks === '*') {
    return Object.keys(task.checks);
  }
  return baseline.requiredChecks;
}

function evaluateApproval(
  blockers: BaselineBlocker[],
  task: TaskSnapshot,
  currentTreeHash: string,
  currentGitState: GitState | null,
  reviewId: string | null,
  reviewRequirement: VerificationBaseline['reviewRequirement'],
  isSameGitState: (left: unknown, right: unknown) => boolean,
): boolean {
  const matchingApproval = task.approvals.find(
    (item) =>
      item.kind === 'code' &&
      item.taskId === task.id &&
      item.tree === currentTreeHash &&
      (reviewRequirement === 'none' && reviewId === null ? true : item.runId === reviewId),
  );
  if (!matchingApproval) {
    blockers.push({
      code: 'approval_missing',
      scope: 'approval',
      message: '尚未记录当前代码版本的用户批准',
    });
    return false;
  }
  if (!currentGitState || !isSameGitState(matchingApproval.gitState, currentGitState)) {
    blockers.push({
      code: 'git_state_unconfirmed',
      scope: 'approval',
      message: 'Git 状态在批准后发生变动，请重新确认',
    });
    return false;
  }
  return true;
}

export function evaluateVerificationBaseline(input: BaselineEvaluationInput): BaselineEvaluation {
  const {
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
    activeCheckAttempt,
  } = input;

  const baseline = resolveVerificationBaseline(task);
  const deliveryPolicy = resolveDeliveryPolicy(task);
  const blockers: BaselineBlocker[] = [];

  if (isDispatchPending(task.entry.operation)) {
    blockers.push({
      code: 'dispatch_uncertain_do_not_retry',
      scope: 'precondition',
      message: '存在未确认的派发操作',
    });
  }
  if (activeCheckAttempt) {
    blockers.push({
      code: 'check_active_or_uncertain',
      scope: 'precondition',
      message: '存在正在运行或未核实的固定检查',
    });
  }
  if (task.writer) {
    blockers.push({
      code: 'writer_still_active',
      scope: 'precondition',
      message: '写权限租约尚未释放',
    });
  }
  if (task.runs.some((run) => run.status === 'running')) {
    blockers.push({
      code: 'finish_existing_run_before_gate',
      scope: 'precondition',
      message: '仍有运行中的子任务轮次',
    });
  }
  if (task.decisions.some(isDecisionPending)) {
    blockers.push({
      code: 'decisions_pending',
      scope: 'precondition',
      message: 'decisions_pending: 还有待拍板或被否决的方案决定',
    });
  }

  if (task.entry.revalidation) {
    if (!implementerRun || implementerRun.runId === task.entry.revalidation.previousRunId) {
      blockers.push({
        code: 'revalidation_implementation_required',
        scope: 'implementation',
        message: '需要由原实施会话按当前版本重新核验',
      });
    }
  }

  if (!implementerRun) {
    blockers.push({
      code: 'implementation_missing',
      scope: 'implementation',
      message: '尚未完成实施轮次',
    });
  } else {
    pushRunEvidenceBlockers(
      blockers,
      'implementation',
      implementerRun,
      currentTreeHash,
      runIntegrity[implementerRun.runId],
      'verify',
    );
    pushModelEvidenceBlockers(blockers, 'implementation', implementerRun, isKnownModelName);
  }

  const requiredChecks = resolveRequiredCheckNames(baseline, task);
  for (const name of requiredChecks) {
    const attempt = latestChecks[name];
    if (!attempt) {
      blockers.push({
        code: `check_missing:${name}`,
        scope: 'checks',
        message: `缺少固定检查记录：${name}`,
      });
      continue;
    }
    if (attempt.status !== 'passed' || attempt.exitCode !== 0) {
      blockers.push({
        code: `check_failed:${name}`,
        scope: 'checks',
        message: `固定检查未通过：${name}`,
      });
      continue;
    }
    if (!attempt.evidenceComplete || !attempt.cleanupVerified) {
      blockers.push({
        code: `check_evidence_incomplete:${name}`,
        scope: 'checks',
        message: `固定检查证据不完整：${name}`,
      });
      continue;
    }
    if (attempt.tree !== currentTreeHash || attempt.afterTree !== currentTreeHash) {
      blockers.push({
        code: `check_stale:${name}`,
        scope: 'checks',
        message: `固定检查版本已过期：${name}`,
      });
      continue;
    }
    if (!checkLogDigestsValid[name]) {
      blockers.push({
        code: `check_log_changed:${name}`,
        scope: 'checks',
        message: `固定检查日志缺失或已变更：${name}`,
      });
    }
  }

  let reviewMode: 'independent' | 'main' | null = null;
  let reviewId: string | null = null;
  const mainReview: MainReviewRecord | null | undefined = task.entry.mainReview;
  const requiresIndependent =
    baseline.reviewRequirement === 'independent' ||
    baseline.reviewRequirement === 'cross_family_independent';

  if (implementerRun) {
    if (requiresIndependent && !reviewerRun) {
      blockers.push({
        code: 'independent_review_required',
        scope: 'review',
        message:
          baseline.reviewRequirement === 'cross_family_independent'
            ? 'independent_review_required: 本项目要求使用不同模型家族做独立审查，不能由主会话审查替代'
            : 'independent_review_required: 本项目要求独立审查，不能由主会话审查替代',
      });
    } else if (reviewerRun) {
      pushRunEvidenceBlockers(
        blockers,
        'review',
        reviewerRun,
        currentTreeHash,
        runIntegrity[reviewerRun.runId],
        'review',
      );
      pushModelEvidenceBlockers(blockers, 'review', reviewerRun, isKnownModelName);
      if (baseline.reviewRequirement === 'cross_family_independent') {
        pushCrossFamilyBlockers(blockers, task, implementerRun, reviewerRun, isKnownModelName);
      }
      reviewMode = 'independent';
      reviewId = reviewerRun.runId;
    } else if (mainReview) {
      if (mainReview.verdict !== 'pass') {
        blockers.push({
          code: `review_not_pass:${mainReview.verdict}`,
          scope: 'review',
          message: `主会话审查未通过：${mainReview.verdict}`,
        });
      } else if (!mainReviewDiffValid) {
        blockers.push({
          code: 'main_review_stale_or_invalid',
          scope: 'review',
          message: '主会话审查对应的代码或补丁已失效',
        });
      } else {
        reviewMode = 'main';
        reviewId = mainReview.id;
      }
    } else if (baseline.reviewRequirement !== 'none') {
      blockers.push({
        code: 'review_missing',
        scope: 'review',
        message: '尚未记录审查结论',
      });
    }
  }

  const technicalPassed = !blockers.some((item) => item.scope !== 'approval');
  let approvalSatisfied = true;
  if (deliveryPolicy.requireUserApproval) {
    if (technicalPassed) {
      approvalSatisfied = evaluateApproval(
        blockers,
        task,
        currentTreeHash,
        currentGitState,
        reviewId,
        baseline.reviewRequirement,
        isSameGitState,
      );
    } else {
      approvalSatisfied = false;
    }
  }

  return {
    treeHash: currentTreeHash,
    baseline,
    deliveryPolicy,
    technicalPassed,
    approvalSatisfied,
    readyForDelivery: technicalPassed && (!deliveryPolicy.requireUserApproval || approvalSatisfied),
    reviewMode,
    reviewId,
    blockers,
  };
}

export function assertBaselineSatisfied(
  evaluation: BaselineEvaluation,
  mode: 'technical' | 'final',
): {
  mode: 'technical' | 'final';
  tree: string;
  reviewMode?: 'independent' | 'main';
  reviewId?: string;
} {
  const technicalBlocker = evaluation.blockers.find((item) => item.scope !== 'approval');
  if (technicalBlocker) {
    throw new WorkflowError(technicalBlocker.code, technicalBlocker.message);
  }
  if (mode === 'final') {
    const approvalBlocker = evaluation.blockers.find((item) => item.scope === 'approval');
    if (approvalBlocker) {
      throw new WorkflowError(approvalBlocker.code, approvalBlocker.message);
    }
  }
  return {
    mode,
    tree: evaluation.treeHash,
    ...(evaluation.reviewMode ? { reviewMode: evaluation.reviewMode } : {}),
    ...(evaluation.reviewId ? { reviewId: evaluation.reviewId } : {}),
  };
}
