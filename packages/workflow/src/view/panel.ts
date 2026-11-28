import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { UsageSummary } from '#adapters/pi-herdr/pi-session-usage';
import type {
  DerivedWorkflowState,
  TaskSnapshot,
  WorkflowActionId,
  WorkflowPhase,
} from '#base/types';
import { formatScopeDescription } from '#domain/paths';
import { summarizeChecks } from '#domain/profile';
import { resolveDeliveryPolicy, resolveVerificationBaseline } from '#domain/verification-baseline';
import { deriveWorkflowState } from '#domain/workflow-state';
import { loadTask } from '#store/sqlite-store';

const PHASE_LABELS: Record<WorkflowPhase, string> = {
  check_running: '固定检查运行中',
  check_cleanup_pending: '检查子进程待核实',
  dispatch_uncertain: '派发状态待确认',
  running_child: '子代理执行中',
  notifications_pending: '等待主会话处理结果',
  review_stale: '代码变动需重新核验',
  decisions_pending: '等待处理方案决定',
  ready_to_implement: '准备实施',
  ready_to_review: '准备审查',
  rework_required: '准备返修',
  review_escalated: '等待人工决定',
  gate_failed: '交付前检查未通过',
  awaiting_code_approval: '等待批准当前代码',
  ready_to_deliver: '准备最终交付',
  delivery_push_failed: '本地已提交（推送失败待重试）',
  delivered_cleanup_pending: '已交付（子窗口待关闭）',
  delivered: '已交付',
  stopped: '已停止',
};

const ACTOR_LABELS: Record<DerivedWorkflowState['nextActor'], string> = {
  main: '主会话',
  user: '你',
  system: '程序',
  none: '无',
};

const ACTION_LABELS: Record<WorkflowActionId, string> = {
  view_status: '查看完整状态',
  doctor: '只读诊断',
  sync: '同步子任务结果',
  approve_hint: '查看代码批准说明',
  resolve_dispatch: '核对或解除派发状态',
  request_main_continue: '让主会话继续处理',
};

export function formatTaskTitle(goal: string, maxLength = 42): string {
  const singleLine = goal.replace(/\s+/g, ' ').trim();
  return singleLine.length > maxLength ? `${singleLine.slice(0, maxLength - 1)}…` : singleLine;
}

export type TaskPanelView = {
  phaseCode: WorkflowPhase;
  phase: string;
  nextActor: string;
  state: '待用户' | '进行中' | '已结束';
  next: string;
  lines: string[];
};

export function buildTaskPanel(
  taskOrDir: TaskSnapshot | string,
  options: { currentTree?: string } = {},
): TaskPanelView {
  const task = typeof taskOrDir === 'string' ? loadTask(taskOrDir) : taskOrDir;
  const derived = deriveWorkflowState(task, options);
  const phaseLabel = PHASE_LABELS[derived.phase];
  const actorLabel = ACTOR_LABELS[derived.nextActor];
  let state: '待用户' | '进行中' | '已结束' = '进行中';
  if (derived.nextActor === 'user') {
    state = '待用户';
  } else if (derived.nextActor === 'none') {
    state = '已结束';
  }

  const activeText =
    derived.activeRuns.length > 0
      ? `执行中：${derived.activeRuns.map((run) => run.role).join('、')}`
      : `返修 ${task.entry.reworks}/${task.policy.maxReworks}`;

  return {
    phaseCode: derived.phase,
    phase: phaseLabel,
    nextActor: actorLabel,
    state,
    next: derived.nextHint,
    lines: [
      `工作流 [${state}] ${formatTaskTitle(task.goal)}`,
      `阶段：${phaseLabel} | 下一步：${actorLabel} | ${activeText}`,
      `下一步：${derived.nextHint}`,
    ],
  };
}

export function listTaskMenuActions(
  taskOrDir: TaskSnapshot | string,
  options: { currentTree?: string } = {},
): {
  panel: TaskPanelView;
  derived: DerivedWorkflowState;
  actions: { id: WorkflowActionId; label: string }[];
} {
  const task = typeof taskOrDir === 'string' ? loadTask(taskOrDir) : taskOrDir;
  const derived = deriveWorkflowState(task, options);
  const panel = buildTaskPanel(task, options);
  const actions = derived.availableActions.map((id) => ({
    id,
    label: ACTION_LABELS[id],
  }));
  return { panel, derived, actions };
}

export function renderTaskStatusReport(taskOrDir: TaskSnapshot | string): string {
  const task = typeof taskOrDir === 'string' ? loadTask(taskOrDir) : taskOrDir;
  const derived = deriveWorkflowState(task);
  const panel = buildTaskPanel(task);
  const checks = summarizeChecks(task);
  const usageFile = resolve(task.taskDir, 'evidence/usage-snapshot.json');
  let usageLine = '尚未生成用量快照';
  if (existsSync(usageFile)) {
    try {
      const usage = JSON.parse(readFileSync(usageFile, 'utf8')) as UsageSummary;
      usageLine = `请求 ${usage.requests} 次，已知估算费用 $${usage.observedCostUsd.toFixed(4)}（仅供参考）`;
    } catch {
      usageLine = '用量快照读取失败';
    }
  }

  const runLines =
    task.runs.length === 0
      ? ['  - 尚未派发子代理']
      : task.runs.map(
          (run) =>
            `  - ${run.role}: ${run.status}${run.verdict ? ` / verdict=${run.verdict}` : ''} (runId=${run.runId.slice(0, 8)})`,
        );

  const verificationBaseline = resolveVerificationBaseline(task);
  const deliveryPolicy = resolveDeliveryPolicy(task);
  let workspaceLabel = 'shared（共享工作区）';
  if (task.workspaceMode === 'worktree') {
    workspaceLabel = `worktree（分支 ${task.worktreeBranch ?? '未知'}，目录 ${task.worktreePath ?? '已清理'}）`;
  }
  const reviewRequirementLabels: Record<typeof verificationBaseline.reviewRequirement, string> = {
    none: '免审查',
    main_or_independent: '主会话或独立审查',
    independent: '必须独立审查',
    cross_family_independent: '跨模型家族独立审查',
  };
  const requiredChecksLabel =
    verificationBaseline.requiredChecks === '*'
      ? '全部已配置检查'
      : verificationBaseline.requiredChecks.join('、') || '无';
  const approvalNote = deliveryPolicy.requireUserApproval
    ? '需用户批准'
    : '满足检查和审查要求后自动交付';
  let deliveryResultLine: string | null = null;
  if (task.deliveryResult) {
    const commitPart = task.deliveryResult.commitHash
      ? ` @ ${task.deliveryResult.commitHash.slice(0, 12)}`
      : '';
    const errorPart = task.deliveryResult.errorMessage
      ? `，错误：${task.deliveryResult.errorMessage}`
      : '';
    deliveryResultLine = `交付执行结果：${task.deliveryResult.status}${commitPart}${errorPart}`;
  }

  return [
    `任务编号：${task.id}`,
    `目标：${task.goal}`,
    `当前阶段：${panel.phase}（${derived.phase}）`,
    `下一步处理方：${panel.nextActor}`,
    `下一步说明：${derived.nextHint}`,
    `工作区模式：${workspaceLabel}`,
    `允许修改范围：${formatScopeDescription(task.allowedPaths)}`,
    `固定检查：${checks.message}`,
    `交付前必检项：${reviewRequirementLabels[verificationBaseline.reviewRequirement]}；必需检查：${requiredChecksLabel}`,
    `交付策略：${deliveryPolicy.action}（${approvalNote}）`,
    ...(deliveryResultLine ? [deliveryResultLine] : []),
    `返修次数：${task.entry.reworks} / ${task.policy.maxReworks}`,
    `跨模型家族审查：${task.policy.requireCrossFamilyReview ? '已开启' : '未开启'}`,
    `角色轮次：`,
    ...runLines,
    `批准记录：${task.approvals.length} 条`,
    `用量汇总：${usageLine}`,
  ].join('\n');
}
