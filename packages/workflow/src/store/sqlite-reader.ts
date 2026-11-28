import { realpathSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

import { assertCondition } from '#base/errors';
import type {
  ApprovalRecord,
  ArtifactCleanupState,
  BaselineRef,
  CheckAttemptRecord,
  CheckpointRecord,
  ChildRole,
  DecisionRecord,
  DiffArtifacts,
  DispatchOperation,
  FixedCheck,
  GitState,
  HandoffPending,
  HistoryEvent,
  ImplementationEvidence,
  MainReviewRecord,
  ModelEvidence,
  NotificationRecord,
  PaneRecord,
  ProjectPolicy,
  ReplacementApproval,
  RevalidationRecord,
  Role,
  RunRecord,
  SessionInterval,
  SessionRecord,
  TaskSnapshot,
  TaskStage,
  UserEvidence,
  WriterLease,
} from '#base/types';

function parseJsonColumn<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) {
    return fallback;
  }
  return JSON.parse(raw) as T;
}

type TaskRow = {
  id: string;
  task_directory: string;
  repository_root: string;
  base_commit: string;
  goal: string;
  stage: string;
  stop_status: string | null;
  stop_reason: string | null;
  status: string;
  flow_template: string;
  workspace_mode: string;
  worktree_path: string | null;
  worktree_branch: string | null;
  allowed_paths_json: string;
  scope_evidence_json: string;
  constraints_json: string;
  checks_json: string;
  policy_json: string;
  agents_json: string;
  git_start_json: string;
  baseline_json: string | null;
  diff_artifacts_json: string | null;
  delivery_result_json: string | null;
  checkpoint_json: string | null;
  artifact_retention: string;
  artifact_cleanup_json: string | null;
  main_session_id: string | null;
  handoff_from_session_id: string | null;
  handoff_started_at: string | null;
  writer_run_id: string | null;
  writer_session_id: string | null;
  writer_acquired_at: string | null;
  active_operation_id: string | null;
  active_main_review_id: string | null;
  rework_count: number;
  revalidation_json: string | null;
  panes_json: string;
  replacements_json: string;
  nudges_json: string;
  retired_sessions_json: string;
  cleanup_state_json: string | null;
  delivered_at: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
};

function mapRunRow(item: Record<string, unknown>): RunRecord {
  return {
    runId: item.run_id as string,
    role: item.role as ChildRole,
    generation: item.generation as number,
    status: item.status as RunRecord['status'],
    ...(item.verdict !== null && item.verdict !== undefined
      ? { verdict: item.verdict as RunRecord['verdict'] }
      : {}),
    phase: item.phase as string,
    reason: item.reason as string,
    ...(item.result_reason !== null && item.result_reason !== undefined
      ? { resultReason: item.result_reason as string }
      : {}),
    thinking: item.thinking_level as string,
    sessionId: item.session_id as string,
    sessionFile: item.session_file as string,
    offsetBytes: item.offset_bytes as number,
    prefixHash: item.prefix_hash as string,
    reportPath: item.report_path as string,
    ...(item.pane_id ? { paneId: item.pane_id as string } : {}),
    ...(item.agent_name ? { agentName: item.agent_name as string } : {}),
    initialTree: item.initial_tree_hash as string,
    ...(item.result_tree_hash !== null && item.result_tree_hash !== undefined
      ? { tree: item.result_tree_hash as string }
      : {}),
    ...(item.report_digest !== null && item.report_digest !== undefined
      ? { reportDigest: item.report_digest as string }
      : {}),
    ...(item.session_length !== null && item.session_length !== undefined
      ? { sessionLength: item.session_length as number }
      : {}),
    ...(item.session_digest !== null && item.session_digest !== undefined
      ? { sessionDigest: item.session_digest as string }
      : {}),
    ...(item.implementation_run_id !== null && item.implementation_run_id !== undefined
      ? { implementationRunId: item.implementation_run_id as string }
      : {}),
    ...(item.implementation_evidence_json
      ? {
          implementationEvidence: JSON.parse(
            item.implementation_evidence_json as string,
          ) as ImplementationEvidence,
        }
      : {}),
    ...(item.model_evidence_json
      ? { modelEvidence: JSON.parse(item.model_evidence_json as string) as ModelEvidence }
      : {}),
    startedAt: item.started_at as string,
    ...(item.finished_at !== null && item.finished_at !== undefined
      ? { finishedAt: item.finished_at as string }
      : {}),
    ...(item.cancelled_at !== null && item.cancelled_at !== undefined
      ? { cancelledAt: item.cancelled_at as string }
      : {}),
  };
}

function readOperation(
  database: DatabaseSync,
  taskId: string,
  operationId: string | null,
): DispatchOperation | null {
  if (!operationId) {
    return null;
  }
  const opRow = database
    .prepare('SELECT * FROM dispatch_operations WHERE id = ? AND task_id = ?')
    .get(operationId, taskId) as Record<string, unknown> | undefined;
  if (!opRow) {
    return null;
  }
  return {
    id: opRow.id as string,
    role: opRow.role as ChildRole,
    kind: opRow.kind as DispatchOperation['kind'],
    status: opRow.status as DispatchOperation['status'],
    phase: opRow.step as DispatchOperation['phase'],
    ...(opRow.run_id ? { runId: opRow.run_id as string } : {}),
    ...(opRow.incremented_reworks ? { incrementedReworks: true } : {}),
    ...(opRow.created_pane ? { createdPane: true } : {}),
    ...(opRow.created_pane_id ? { createdPaneId: opRow.created_pane_id as string } : {}),
    ...(opRow.error_message ? { error: opRow.error_message as string } : {}),
    ...(opRow.resolved_by
      ? { resolvedBy: opRow.resolved_by as DispatchOperation['resolvedBy'] }
      : {}),
    ...(opRow.resolved_at ? { resolvedAt: opRow.resolved_at as string } : {}),
  };
}

function readMainReview(
  database: DatabaseSync,
  taskId: string,
  reviewId: string | null,
): MainReviewRecord | null {
  if (!reviewId) {
    return null;
  }
  const revRow = database
    .prepare('SELECT * FROM task_reviews WHERE id = ? AND task_id = ?')
    .get(reviewId, taskId) as Record<string, unknown> | undefined;
  if (!revRow) {
    return null;
  }
  return {
    id: revRow.id as string,
    mode: 'main',
    verdict: revRow.verdict as MainReviewRecord['verdict'],
    reason: revRow.reason as string,
    tree: revRow.tree_hash as string,
    implementationRunId: revRow.implementation_run_id as string,
    diffPatch: (revRow.diff_patch_path as string) ?? '',
    diffSha256: (revRow.diff_sha256 as string) ?? '',
    reviewerSessionId: revRow.reviewer_session_id as string,
    recordedAt: revRow.recorded_at as string,
  };
}

function readTaskEvents(
  database: DatabaseSync,
  taskId: string,
): { history: HistoryEvent[]; notifications: NotificationRecord[] } {
  const eventRows = database
    .prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY sequence ASC')
    .all(taskId) as Record<string, unknown>[];

  const history: HistoryEvent[] = [];
  const notifications: NotificationRecord[] = [];
  for (const item of eventRows) {
    if (Number(item.requires_delivery) === 1) {
      const payload = JSON.parse(item.payload_json as string) as {
        status?: string;
        verdict?: NotificationRecord['verdict'];
        reportPath?: string | null;
      };
      notifications.push({
        id: item.event_id as string,
        runId: (item.run_id as string) ?? '',
        status: payload.status ?? (item.kind as string),
        verdict: payload.verdict ?? null,
        reportPath: payload.reportPath ?? null,
        createdAt: item.created_at as string,
        deliveredAt: (item.delivered_at as string | null) ?? null,
      });
    } else {
      history.push({
        seq: item.sequence as number,
        eventId: item.event_id as string,
        kind: item.kind as string,
        ...(item.operation_id ? { operationId: item.operation_id as string } : {}),
        ...(item.role ? { role: item.role as Role } : {}),
        ...(item.run_id ? { runId: item.run_id as string } : {}),
        ...(item.session_id ? { sessionId: item.session_id as string } : {}),
        payload: JSON.parse(item.payload_json as string) as Record<string, unknown>,
        createdAt: item.created_at as string,
      });
    }
  }
  return { history, notifications };
}

export function readTaskAggregate(database: DatabaseSync, taskDir: string): TaskSnapshot {
  const row = database.prepare('SELECT * FROM tasks LIMIT 1').get() as TaskRow | undefined;
  assertCondition(row !== undefined, 'task_state_empty');

  const realDir = realpathSync(taskDir);
  assertCondition(realpathSync(row.task_directory) === realDir, 'task_directory_mismatch');

  const runRows = database
    .prepare('SELECT * FROM task_runs WHERE task_id = ? ORDER BY generation DESC, started_at DESC')
    .all(row.id) as Record<string, unknown>[];
  const runs = runRows.map(mapRunRow);

  const operation = readOperation(database, row.id, row.active_operation_id);
  const mainReview = readMainReview(database, row.id, row.active_main_review_id);

  const decisionRows = database
    .prepare('SELECT * FROM task_decisions WHERE task_id = ? ORDER BY rowid ASC')
    .all(row.id) as Record<string, unknown>[];
  const decisions: DecisionRecord[] = decisionRows.map((item) => ({
    id: item.id as string,
    question: item.question as string,
    ...(item.recommendation ? { recommendation: item.recommendation as string } : {}),
    ...(item.options_json ? { options: JSON.parse(item.options_json as string) as string[] } : {}),
    ...(item.recommended_option ? { recommendedOption: item.recommended_option as string } : {}),
    status: item.status as DecisionRecord['status'],
    ...(item.answer !== null && item.answer !== undefined ? { answer: item.answer as string } : {}),
    ...(item.answer_kind ? { answerKind: item.answer_kind as DecisionRecord['answerKind'] } : {}),
    updatedAt: item.updated_at as string,
  }));

  const approvalRows = database
    .prepare('SELECT * FROM task_approvals WHERE task_id = ? ORDER BY rowid ASC')
    .all(row.id) as Record<string, unknown>[];
  const approvals: ApprovalRecord[] = approvalRows.map((item) => ({
    id: item.id as string,
    kind: item.kind as ApprovalRecord['kind'],
    taskId: item.task_id as string,
    ...(item.run_id ? { runId: item.run_id as string } : {}),
    ...(item.tree_hash ? { tree: item.tree_hash as string } : {}),
    ...(item.allowed_paths_json
      ? { scope: JSON.parse(item.allowed_paths_json as string) as string[] }
      : {}),
    ...(item.git_state_json
      ? { gitState: JSON.parse(item.git_state_json as string) as GitState }
      : {}),
    ...(item.action_digest ? { actionDigest: item.action_digest as string } : {}),
    ...(item.evidence_json
      ? { evidence: JSON.parse(item.evidence_json as string) as ApprovalRecord['evidence'] }
      : {}),
    ...(item.source ? { source: item.source as string } : {}),
    recordedAt: item.recorded_at as string,
  }));

  const checkRows = database
    .prepare('SELECT * FROM check_attempts WHERE task_id = ? ORDER BY started_at ASC, rowid ASC')
    .all(row.id) as Record<string, unknown>[];
  const checkAttempts: CheckAttemptRecord[] = checkRows.map((item) => ({
    attemptId: item.attempt_id as string,
    checkName: item.check_name as string,
    ownerPid: item.owner_pid as number,
    ownerStartedAt: (item.owner_started_at as string | null) ?? null,
    processGroupId: (item.process_group_id as number | null) ?? null,
    status: item.status as CheckAttemptRecord['status'],
    exitCode: (item.exit_code as number | null) ?? null,
    tree: item.before_tree_hash as string,
    afterTree: (item.after_tree_hash as string | null) ?? null,
    logPath: item.log_path as string,
    logDigest: (item.log_digest as string | null) ?? null,
    termination: (item.termination as CheckAttemptRecord['termination']) ?? null,
    evidenceComplete: Boolean(item.evidence_complete),
    cleanupVerified: Boolean(item.cleanup_verified),
    cleanupError: (item.cleanup_error as string | null) ?? null,
    failureLines: JSON.parse(
      (item.failure_lines_json as string) || '[]',
    ) as CheckAttemptRecord['failureLines'],
    isActive: Boolean(item.is_active),
    startedAt: item.started_at as string,
    finishedAt: (item.finished_at as string | null) ?? null,
    resolvedAt: (item.resolved_at as string | null) ?? null,
  }));

  const sessionRows = database
    .prepare('SELECT * FROM task_sessions WHERE task_id = ? ORDER BY rowid ASC')
    .all(row.id) as Record<string, unknown>[];
  const sessions: SessionRecord[] = sessionRows.map((item) => ({
    sessionId: item.session_id as string,
    role: item.role as Role,
    sessionFile: (item.session_file as string | null) ?? null,
    startBytes: item.start_bytes as number,
    intervals: JSON.parse((item.intervals_json as string) || '[]') as SessionInterval[],
    observationsFile: (item.observations_file as string | null) ?? null,
    phase: item.phase as string,
    reason: item.reason as string,
    actualProvider: (item.actual_provider as string | null) ?? null,
    actualModel: (item.actual_model as string | null) ?? null,
    actualModelSource: item.actual_model_source as SessionRecord['actualModelSource'],
    observedFamily: (item.observed_family as string | null) ?? null,
    thinkingLevel: (item.thinking_level as string | null) ?? null,
    providerThinkingLevel: (item.provider_thinking_level as string | null) ?? null,
    modelEvidenceRunId: (item.model_evidence_run_id as string | null) ?? null,
  }));

  const { history, notifications } = readTaskEvents(database, row.id);

  const handoffPending: HandoffPending | null =
    row.handoff_from_session_id && row.handoff_started_at
      ? { fromSessionId: row.handoff_from_session_id, startedAt: row.handoff_started_at }
      : null;

  const writer: WriterLease | null =
    row.writer_run_id && row.writer_session_id && row.writer_acquired_at
      ? {
          role: 'implementer',
          runId: row.writer_run_id,
          sessionId: row.writer_session_id,
          acquiredAt: row.writer_acquired_at,
        }
      : null;

  return {
    id: row.id,
    taskDir: row.task_directory,
    repo: row.repository_root,
    base: row.base_commit,
    goal: row.goal,
    stage: row.stage as TaskStage,
    stopStatus: (row.stop_status as TaskSnapshot['stopStatus']) ?? null,
    status: row.status as TaskSnapshot['status'],
    flowTemplate: row.flow_template as TaskSnapshot['flowTemplate'],
    workspaceMode: row.workspace_mode as TaskSnapshot['workspaceMode'],
    worktreePath: row.worktree_path,
    worktreeBranch: row.worktree_branch,
    allowedPaths: parseJsonColumn<string[]>(row.allowed_paths_json, []),
    scopeEvidence: parseJsonColumn<UserEvidence>(row.scope_evidence_json, {}),
    constraints: parseJsonColumn<string[]>(row.constraints_json, []),
    checks: parseJsonColumn<Record<string, FixedCheck>>(row.checks_json, {}),
    policy: JSON.parse(row.policy_json) as ProjectPolicy,
    agents: parseJsonColumn<TaskSnapshot['agents']>(row.agents_json, {}),
    gitStart: JSON.parse(row.git_start_json) as GitState,
    baseline: parseJsonColumn<BaselineRef | null>(row.baseline_json, null),
    writer,
    entry: {
      mainSessionId: row.main_session_id,
      handoffPending,
      panes: parseJsonColumn<Partial<Record<ChildRole, PaneRecord>>>(row.panes_json, {}),
      operation,
      reworks: row.rework_count,
      nudges: parseJsonColumn<Record<string, number>>(row.nudges_json, {}),
      mainReview,
      revalidation: parseJsonColumn<RevalidationRecord | null>(row.revalidation_json, null),
      replacements: parseJsonColumn<Partial<Record<ChildRole, ReplacementApproval>>>(
        row.replacements_json,
        {},
      ),
      deliveredAt: row.delivered_at,
      stopReason: row.stop_reason,
      cleanup: parseJsonColumn<TaskSnapshot['entry']['cleanup']>(row.cleanup_state_json, null),
    },
    runs,
    approvals,
    decisions,
    sessions,
    checkAttempts,
    notifications,
    history,
    diffArtifacts: parseJsonColumn<DiffArtifacts | null>(row.diff_artifacts_json, null),
    deliveryResult: parseJsonColumn<TaskSnapshot['deliveryResult']>(row.delivery_result_json, null),
    artifactRetention: row.artifact_retention as TaskSnapshot['artifactRetention'],
    artifactCleanup: parseJsonColumn<ArtifactCleanupState | null>(row.artifact_cleanup_json, null),
    checkpoint: parseJsonColumn<CheckpointRecord | null>(row.checkpoint_json, null),
    retiredSessions: parseJsonColumn<string[]>(row.retired_sessions_json, []),
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
