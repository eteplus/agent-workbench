import type { DerivedWorkflowState, TaskSnapshot, WorkflowActionId } from '#base/types';
import { computeTreeHash } from '#git/client';

import {
  evaluateTaskBaseline,
  getActiveCheckAttempt,
  getCurrentReviewerRun,
  getCurrentRunForRole,
  getStaleReviewTree,
  isDecisionPending,
  isDispatchPending,
  isMainReviewCurrent,
  isTerminalTask,
} from './gates.ts';
import { getTaskWorkingRoot } from './paths.ts';

export function deriveWorkflowState(
  task: TaskSnapshot,
  options: { currentTree?: string } = {},
): DerivedWorkflowState {
  const activeRuns = task.runs.filter((run) => run.status === 'running');
  const pendingNotifications = task.notifications.filter((item) => !item.deliveredAt);
  const baseActions: WorkflowActionId[] = ['view_status', 'doctor'];

  if (task.stage === 'delivered' || task.entry.deliveredAt) {
    if (!task.entry.cleanup?.complete) {
      return {
        phase: 'delivered_cleanup_pending',
        nextActor: 'user',
        staleReviewTree: null,
        activeRuns,
        pendingNotifications,
        blockingReasons: ['cleanup_incomplete'],
        availableActions: baseActions,
        nextHint:
          '任务已经交付，但还有本任务打开的子窗口未关闭；可以输入 /workflow:cleanup 核对并关闭。',
      };
    }
    return {
      phase: 'delivered',
      nextActor: 'none',
      staleReviewTree: null,
      activeRuns,
      pendingNotifications,
      blockingReasons: [],
      availableActions: baseActions,
      nextHint: '任务已完成并清理完毕。',
    };
  }

  if (isTerminalTask(task)) {
    const displayStatus = task.stopStatus ?? task.status;
    return {
      phase: 'stopped',
      nextActor: 'none',
      staleReviewTree: null,
      activeRuns,
      pendingNotifications,
      blockingReasons: [displayStatus],
      availableActions: baseActions,
      nextHint: `任务已停止（状态：${displayStatus}${task.entry.stopReason ? `，原因：${task.entry.stopReason}` : ''}）。`,
    };
  }

  if (task.deliveryResult?.status === 'committed_push_failed') {
    const shortCommit = task.deliveryResult.commitHash?.slice(0, 12) ?? '未知';
    const remoteName = task.deliveryResult.remoteName ?? 'origin';
    const detail = task.deliveryResult.errorMessage
      ? `（${task.deliveryResult.errorMessage}）`
      : '';
    return {
      phase: 'delivery_push_failed',
      nextActor: 'user',
      staleReviewTree: null,
      activeRuns,
      pendingNotifications,
      blockingReasons: ['delivery_push_failed'],
      availableActions: [...baseActions, 'request_main_continue'],
      nextHint: `本地提交 ${shortCommit} 已保留，推送到 ${remoteName} 失败${detail}。修复远端配置或 Git 认证后，让主会话再次调用 workflow_finalize 重新推送即可（不会重复提交）。`,
    };
  }

  const runningCheck = getActiveCheckAttempt(task);
  if (runningCheck) {
    const waitingCleanup = runningCheck.finishedAt !== null && !runningCheck.cleanupVerified;
    return {
      phase: waitingCleanup ? 'check_cleanup_pending' : 'check_running',
      nextActor: waitingCleanup ? 'user' : 'system',
      staleReviewTree: null,
      activeRuns,
      pendingNotifications,
      blockingReasons: ['check_active_or_uncertain'],
      availableActions: baseActions,
      nextHint: waitingCleanup
        ? `检查 ${runningCheck.checkName} 结束后仍有子进程状态未确认，请核查进程组 ${runningCheck.processGroupId ?? '未知'} 后执行解锁。`
        : `固定检查 ${runningCheck.checkName} 正在运行，请等待结束。`,
    };
  }

  if (isDispatchPending(task.entry.operation)) {
    return {
      phase: 'dispatch_uncertain',
      nextActor: 'user',
      staleReviewTree: null,
      activeRuns,
      pendingNotifications,
      blockingReasons: ['dispatch_uncertain_do_not_retry'],
      availableActions: [...baseActions, 'resolve_dispatch'],
      nextHint: '上一次派发是否送达还不确定，请通过菜单核对或解除，不要重复派发。',
    };
  }

  if (activeRuns.length > 0) {
    const roles = activeRuns.map((run) => run.role).join('、');
    return {
      phase: 'running_child',
      nextActor: 'system',
      staleReviewTree: null,
      activeRuns,
      pendingNotifications,
      blockingReasons: ['child_run_active'],
      availableActions: [...baseActions, 'sync'],
      nextHint: `子代理正在执行（${roles}），完成后会自动通知主会话。`,
    };
  }

  if (pendingNotifications.length > 0) {
    return {
      phase: 'notifications_pending',
      nextActor: 'main',
      staleReviewTree: null,
      activeRuns,
      pendingNotifications,
      blockingReasons: ['notifications_pending'],
      availableActions: [...baseActions, 'sync', 'request_main_continue'],
      nextHint: `有 ${pendingNotifications.length} 条子任务结果还没交给主会话，等待同步后由主会话继续处理。`,
    };
  }

  const currentTree = options.currentTree ?? computeTreeHash(getTaskWorkingRoot(task), task.base);

  const stale = getStaleReviewTree(task, currentTree);
  if (stale) {
    return {
      phase: 'review_stale',
      nextActor: 'user',
      staleReviewTree: stale,
      activeRuns,
      pendingNotifications,
      blockingReasons: ['review_version_stale'],
      availableActions: baseActions,
      nextHint:
        '当前代码相比上次审查通过的版本又有变动，请先输入 /workflow:revalidate 确认后重新检查和审查。',
    };
  }

  const pendingDecisions = task.decisions.filter(isDecisionPending);
  if (pendingDecisions.length > 0) {
    return {
      phase: 'decisions_pending',
      nextActor: 'user',
      staleReviewTree: null,
      activeRuns,
      pendingNotifications,
      blockingReasons: ['decisions_pending'],
      availableActions: [...baseActions, 'request_main_continue'],
      nextHint: `还有 ${pendingDecisions.length} 项待拍板或被否决的方案决定，请先处理后再继续。`,
    };
  }

  const implementerRun = getCurrentRunForRole(task, 'implementer');
  const reviewerRun = getCurrentReviewerRun(task, implementerRun);
  const mainReview = task.entry.mainReview;

  if (!implementerRun) {
    return {
      phase: 'ready_to_implement',
      nextActor: 'main',
      staleReviewTree: null,
      activeRuns,
      pendingNotifications,
      blockingReasons: ['implementation_missing'],
      availableActions: [...baseActions, 'request_main_continue'],
      nextHint: '由主会话完善计划后，调用 workflow_dispatch 派 implementer 开始改代码。',
    };
  }

  if (task.entry.revalidation && implementerRun.runId === task.entry.revalidation.previousRunId) {
    return {
      phase: 'rework_required',
      nextActor: 'main',
      staleReviewTree: null,
      activeRuns,
      pendingNotifications,
      blockingReasons: ['revalidation_implementation_required'],
      availableActions: [...baseActions, 'request_main_continue'],
      nextHint: '已确认按当前版本重新核验，请主会话继续派原实施会话重新检查。',
    };
  }

  if (implementerRun.status !== 'done') {
    return {
      phase: 'ready_to_implement',
      nextActor: 'main',
      staleReviewTree: null,
      activeRuns,
      pendingNotifications,
      blockingReasons: [`implementation_${implementerRun.status}`],
      availableActions: [...baseActions, 'request_main_continue'],
      nextHint: `上一轮实施结果是 ${implementerRun.status}，请主会话看完报告后调用 workflow_resume 继续原实施会话，或处理卡住的问题。`,
    };
  }

  const hasCurrentIndependentReview = Boolean(reviewerRun);
  const currentMainReview =
    !hasCurrentIndependentReview &&
    mainReview &&
    isMainReviewCurrent(task, implementerRun, mainReview, currentTree)
      ? mainReview
      : null;

  if (reviewerRun && reviewerRun.status === 'done') {
    if (reviewerRun.verdict === 'rework') {
      return {
        phase: 'rework_required',
        nextActor: 'main',
        staleReviewTree: null,
        activeRuns,
        pendingNotifications,
        blockingReasons: ['review_requested_rework'],
        availableActions: [...baseActions, 'request_main_continue'],
        nextHint: '独立审查要求返修，请主会话调用 workflow_rework 交回原实施会话修改。',
      };
    }
    if (reviewerRun.verdict === 'fail' || reviewerRun.verdict === 'human') {
      return {
        phase: 'review_escalated',
        nextActor: 'user',
        staleReviewTree: null,
        activeRuns,
        pendingNotifications,
        blockingReasons: [`review_verdict_${reviewerRun.verdict}`],
        availableActions: baseActions,
        nextHint: `独立审查结论为 ${reviewerRun.verdict}，请查看审查报告后再决定怎么处理。`,
      };
    }
  } else if (reviewerRun && reviewerRun.status !== 'done') {
    return {
      phase: 'review_escalated',
      nextActor: 'user',
      staleReviewTree: null,
      activeRuns,
      pendingNotifications,
      blockingReasons: [`review_${reviewerRun.status}`],
      availableActions: [...baseActions, 'request_main_continue'],
      nextHint: `独立审查未正常完成（状态：${reviewerRun.status}），请查看报告后决定重试或人工处理。`,
    };
  } else if (currentMainReview) {
    if (currentMainReview.verdict === 'rework') {
      return {
        phase: 'rework_required',
        nextActor: 'main',
        staleReviewTree: null,
        activeRuns,
        pendingNotifications,
        blockingReasons: ['main_review_requested_rework'],
        availableActions: [...baseActions, 'request_main_continue'],
        nextHint: '主会话审查要求返修，请调用 workflow_rework 交回原实施会话修改。',
      };
    }
    if (currentMainReview.verdict === 'fail' || currentMainReview.verdict === 'human') {
      return {
        phase: 'review_escalated',
        nextActor: 'user',
        staleReviewTree: null,
        activeRuns,
        pendingNotifications,
        blockingReasons: [`main_review_verdict_${currentMainReview.verdict}`],
        availableActions: baseActions,
        nextHint: `主会话审查结论为 ${currentMainReview.verdict}，请人工查看后再决定下一步。`,
      };
    }
  } else {
    const baseline = task.policy.verificationBaseline;
    if (!baseline || baseline.reviewRequirement !== 'none') {
      return {
        phase: 'ready_to_review',
        nextActor: 'main',
        staleReviewTree: null,
        activeRuns,
        pendingNotifications,
        blockingReasons: ['review_missing'],
        availableActions: [...baseActions, 'request_main_continue'],
        nextHint:
          task.policy.requireCrossFamilyReview ||
          baseline?.reviewRequirement === 'cross_family_independent'
            ? '实施已完成；本项目要求跨模型家族独立审查，请主会话先看差异再派独立 reviewer。'
            : '实施已完成；请主会话先调用 workflow_diff 查看差异，小改动直接用 workflow_main_review，大改动派独立 reviewer。',
      };
    }
  }

  // 单次纯评估验证基线，不再用 try/catch 重复执行两遍 checkTaskGate。
  const evaluation = evaluateTaskBaseline(task, currentTree);

  if (!evaluation.technicalPassed) {
    const blocker = evaluation.blockers.find((item) => item.scope !== 'approval');
    return {
      phase: 'gate_failed',
      nextActor: 'main',
      staleReviewTree: null,
      activeRuns,
      pendingNotifications,
      blockingReasons: [blocker?.code ?? 'technical_gate_failed'],
      availableActions: [...baseActions, 'request_main_continue'],
      nextHint: `交付前检查未通过（${blocker?.message ?? 'technical_gate_failed'}），请先处理后再继续。`,
    };
  }

  if (evaluation.readyForDelivery) {
    return {
      phase: 'ready_to_deliver',
      nextActor: 'main',
      staleReviewTree: null,
      activeRuns,
      pendingNotifications,
      blockingReasons: [],
      availableActions: [...baseActions, 'request_main_continue'],
      nextHint: '检查、审查和你的批准都已齐备，请主会话调用 workflow_finalize 完成交付和清理。',
    };
  }

  const approvalBlocker = evaluation.blockers.find((item) => item.scope === 'approval');
  const code = approvalBlocker?.code ?? 'approval_missing';
  return {
    phase: 'awaiting_code_approval',
    nextActor: 'user',
    staleReviewTree: null,
    activeRuns,
    pendingNotifications,
    blockingReasons: [code],
    availableActions: [...baseActions, 'approve_hint'],
    nextHint:
      code === 'git_state_unconfirmed'
        ? 'Git 状态在批准后又变了，请重新确认差异后输入 /workflow:approve。'
        : '检查和审查都已通过，请核对代码改动和报告后输入 /workflow:approve 批准当前版本。',
  };
}
