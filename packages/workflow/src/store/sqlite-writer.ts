import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import type { TaskSnapshot } from '#base/types';

function writeTaskHeaderRow(database: DatabaseSync, snapshot: TaskSnapshot): void {
  database
    .prepare(
      `INSERT INTO tasks (
        id, task_directory, repository_root, base_commit, goal, stage, stop_status, stop_reason,
        status, flow_template, workspace_mode, worktree_path, worktree_branch, allowed_paths_json, scope_evidence_json,
        constraints_json, checks_json, policy_json, agents_json, git_start_json, baseline_json,
        diff_artifacts_json, delivery_result_json, checkpoint_json, artifact_retention, artifact_cleanup_json,
        main_session_id, handoff_from_session_id, handoff_started_at,
        writer_run_id, writer_session_id, writer_acquired_at,
        active_operation_id, active_main_review_id, rework_count, revalidation_json,
        panes_json, replacements_json, nudges_json, retired_sessions_json,
        cleanup_state_json, delivered_at, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        stage = excluded.stage,
        stop_status = excluded.stop_status,
        stop_reason = excluded.stop_reason,
        status = excluded.status,
        workspace_mode = excluded.workspace_mode,
        worktree_path = excluded.worktree_path,
        worktree_branch = excluded.worktree_branch,
        allowed_paths_json = excluded.allowed_paths_json,
        scope_evidence_json = excluded.scope_evidence_json,
        constraints_json = excluded.constraints_json,
        checks_json = excluded.checks_json,
        policy_json = excluded.policy_json,
        agents_json = excluded.agents_json,
        baseline_json = excluded.baseline_json,
        diff_artifacts_json = excluded.diff_artifacts_json,
        delivery_result_json = excluded.delivery_result_json,
        checkpoint_json = excluded.checkpoint_json,
        artifact_cleanup_json = excluded.artifact_cleanup_json,
        main_session_id = excluded.main_session_id,
        handoff_from_session_id = excluded.handoff_from_session_id,
        handoff_started_at = excluded.handoff_started_at,
        writer_run_id = excluded.writer_run_id,
        writer_session_id = excluded.writer_session_id,
        writer_acquired_at = excluded.writer_acquired_at,
        active_operation_id = excluded.active_operation_id,
        active_main_review_id = excluded.active_main_review_id,
        rework_count = excluded.rework_count,
        revalidation_json = excluded.revalidation_json,
        panes_json = excluded.panes_json,
        replacements_json = excluded.replacements_json,
        nudges_json = excluded.nudges_json,
        retired_sessions_json = excluded.retired_sessions_json,
        cleanup_state_json = excluded.cleanup_state_json,
        delivered_at = excluded.delivered_at,
        revision = excluded.revision,
        updated_at = excluded.updated_at`,
    )
    .run(
      snapshot.id,
      snapshot.taskDir,
      snapshot.repo,
      snapshot.base,
      snapshot.goal,
      snapshot.stage,
      snapshot.stopStatus ?? null,
      snapshot.entry.stopReason ?? null,
      snapshot.status,
      snapshot.flowTemplate,
      snapshot.workspaceMode ?? 'shared',
      snapshot.worktreePath ?? null,
      snapshot.worktreeBranch ?? null,
      JSON.stringify(snapshot.allowedPaths),
      JSON.stringify(snapshot.scopeEvidence),
      JSON.stringify(snapshot.constraints),
      JSON.stringify(snapshot.checks),
      JSON.stringify(snapshot.policy),
      JSON.stringify(snapshot.agents),
      JSON.stringify(snapshot.gitStart),
      snapshot.baseline ? JSON.stringify(snapshot.baseline) : null,
      snapshot.diffArtifacts ? JSON.stringify(snapshot.diffArtifacts) : null,
      snapshot.deliveryResult ? JSON.stringify(snapshot.deliveryResult) : null,
      snapshot.checkpoint ? JSON.stringify(snapshot.checkpoint) : null,
      snapshot.artifactRetention,
      snapshot.artifactCleanup ? JSON.stringify(snapshot.artifactCleanup) : null,
      snapshot.entry.mainSessionId,
      snapshot.entry.handoffPending?.fromSessionId ?? null,
      snapshot.entry.handoffPending?.startedAt ?? null,
      snapshot.writer?.runId ?? null,
      snapshot.writer?.sessionId ?? null,
      snapshot.writer?.acquiredAt ?? null,
      snapshot.entry.operation?.id ?? null,
      snapshot.entry.mainReview?.id ?? null,
      snapshot.entry.reworks,
      snapshot.entry.revalidation ? JSON.stringify(snapshot.entry.revalidation) : null,
      JSON.stringify(snapshot.entry.panes),
      JSON.stringify(snapshot.entry.replacements),
      JSON.stringify(snapshot.entry.nudges),
      JSON.stringify(snapshot.retiredSessions),
      snapshot.entry.cleanup ? JSON.stringify(snapshot.entry.cleanup) : null,
      snapshot.entry.deliveredAt ?? null,
      snapshot.revision,
      snapshot.createdAt,
      snapshot.updatedAt,
    );
}

function writeRunsAndDispatchRows(database: DatabaseSync, snapshot: TaskSnapshot): void {
  const upsertRun = database.prepare(
    `INSERT INTO task_runs (
      run_id, task_id, role, generation, status, verdict, phase, reason, result_reason,
      thinking_level, session_id, session_file, offset_bytes, prefix_hash, report_path,
      pane_id, agent_name,
      initial_tree_hash, result_tree_hash, report_digest, session_length, session_digest,
      implementation_run_id, implementation_evidence_json, model_evidence_json,
      started_at, finished_at, cancelled_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET
      status = excluded.status,
      verdict = excluded.verdict,
      result_reason = excluded.result_reason,
      pane_id = excluded.pane_id,
      agent_name = excluded.agent_name,
      result_tree_hash = excluded.result_tree_hash,
      report_digest = excluded.report_digest,
      session_length = excluded.session_length,
      session_digest = excluded.session_digest,
      implementation_run_id = excluded.implementation_run_id,
      implementation_evidence_json = excluded.implementation_evidence_json,
      model_evidence_json = excluded.model_evidence_json,
      finished_at = excluded.finished_at,
      cancelled_at = excluded.cancelled_at`,
  );
  for (const run of snapshot.runs) {
    upsertRun.run(
      run.runId,
      snapshot.id,
      run.role,
      run.generation,
      run.status,
      run.verdict ?? null,
      run.phase,
      run.reason,
      run.resultReason ?? null,
      run.thinking,
      run.sessionId,
      run.sessionFile,
      run.offsetBytes,
      run.prefixHash,
      run.reportPath,
      run.paneId ?? null,
      run.agentName ?? null,
      run.initialTree,
      run.tree ?? null,
      run.reportDigest ?? null,
      run.sessionLength ?? null,
      run.sessionDigest ?? null,
      run.implementationRunId ?? null,
      run.implementationEvidence ? JSON.stringify(run.implementationEvidence) : null,
      run.modelEvidence ? JSON.stringify(run.modelEvidence) : null,
      run.startedAt,
      run.finishedAt ?? null,
      run.cancelledAt ?? null,
    );
  }

  if (snapshot.entry.operation) {
    const operation = snapshot.entry.operation;
    database
      .prepare(
        `INSERT INTO dispatch_operations (
          id, task_id, role, kind, status, step, run_id, incremented_reworks,
          created_pane, created_pane_id, error_message, resolved_by, resolved_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          step = excluded.step,
          run_id = excluded.run_id,
          incremented_reworks = excluded.incremented_reworks,
          created_pane = excluded.created_pane,
          created_pane_id = excluded.created_pane_id,
          error_message = excluded.error_message,
          resolved_by = excluded.resolved_by,
          resolved_at = excluded.resolved_at,
          updated_at = excluded.updated_at`,
      )
      .run(
        operation.id,
        snapshot.id,
        operation.role,
        operation.kind,
        operation.status,
        operation.phase,
        operation.runId ?? null,
        operation.incrementedReworks ? 1 : 0,
        operation.createdPane ? 1 : 0,
        operation.createdPaneId ?? null,
        operation.error ?? null,
        operation.resolvedBy ?? null,
        operation.resolvedAt ?? null,
        snapshot.updatedAt,
      );
  }

  if (snapshot.entry.mainReview) {
    const mainReview = snapshot.entry.mainReview;
    database
      .prepare(
        `INSERT INTO task_reviews (
          id, task_id, implementation_run_id, mode, reviewer_run_id, reviewer_session_id,
          verdict, reason, tree_hash, diff_patch_path, diff_sha256, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          verdict = excluded.verdict,
          reason = excluded.reason,
          tree_hash = excluded.tree_hash,
          diff_patch_path = excluded.diff_patch_path,
          diff_sha256 = excluded.diff_sha256,
          recorded_at = excluded.recorded_at`,
      )
      .run(
        mainReview.id,
        snapshot.id,
        mainReview.implementationRunId,
        'main',
        null,
        mainReview.reviewerSessionId,
        mainReview.verdict,
        mainReview.reason,
        mainReview.tree,
        mainReview.diffPatch,
        mainReview.diffSha256,
        mainReview.recordedAt,
      );
  }
}

function writeDecisionsAndApprovals(database: DatabaseSync, snapshot: TaskSnapshot): void {
  const upsertDecision = database.prepare(
    `INSERT INTO task_decisions (
      task_id, id, question, recommendation, options_json, recommended_option,
      status, answer, answer_kind, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(task_id, id) DO UPDATE SET
      question = excluded.question,
      recommendation = excluded.recommendation,
      options_json = excluded.options_json,
      recommended_option = excluded.recommended_option,
      status = excluded.status,
      answer = excluded.answer,
      answer_kind = excluded.answer_kind,
      updated_at = excluded.updated_at`,
  );
  for (const decision of snapshot.decisions) {
    upsertDecision.run(
      snapshot.id,
      decision.id,
      decision.question,
      decision.recommendation ?? null,
      decision.options ? JSON.stringify(decision.options) : null,
      decision.recommendedOption ?? null,
      decision.status,
      decision.answer ?? null,
      decision.answerKind ?? null,
      decision.updatedAt,
    );
  }

  const insertApproval = database.prepare(
    `INSERT OR IGNORE INTO task_approvals (
      id, task_id, kind, run_id, tree_hash, allowed_paths_json, git_state_json,
      action_digest, evidence_json, source, recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const approval of snapshot.approvals) {
    insertApproval.run(
      approval.id,
      snapshot.id,
      approval.kind,
      approval.runId ?? null,
      approval.tree ?? null,
      approval.scope ? JSON.stringify(approval.scope) : null,
      approval.gitState ? JSON.stringify(approval.gitState) : null,
      approval.actionDigest ?? null,
      approval.evidence ? JSON.stringify(approval.evidence) : null,
      approval.source ?? null,
      approval.recordedAt,
    );
  }
}

function writeChecksAndSessions(database: DatabaseSync, snapshot: TaskSnapshot): void {
  const upsertCheck = database.prepare(
    `INSERT INTO check_attempts (
      attempt_id, task_id, check_name, owner_pid, owner_started_at, process_group_id,
      status, exit_code, before_tree_hash, after_tree_hash, log_path, log_digest,
      termination, evidence_complete, cleanup_verified, cleanup_error,
      failure_lines_json, is_active, started_at, finished_at, resolved_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(attempt_id) DO UPDATE SET
      owner_started_at = excluded.owner_started_at,
      process_group_id = excluded.process_group_id,
      status = excluded.status,
      exit_code = excluded.exit_code,
      after_tree_hash = excluded.after_tree_hash,
      log_digest = excluded.log_digest,
      termination = excluded.termination,
      evidence_complete = excluded.evidence_complete,
      cleanup_verified = excluded.cleanup_verified,
      cleanup_error = excluded.cleanup_error,
      failure_lines_json = excluded.failure_lines_json,
      is_active = excluded.is_active,
      finished_at = excluded.finished_at,
      resolved_at = excluded.resolved_at`,
  );
  for (const attempt of snapshot.checkAttempts) {
    upsertCheck.run(
      attempt.attemptId,
      snapshot.id,
      attempt.checkName,
      attempt.ownerPid,
      attempt.ownerStartedAt ?? null,
      attempt.processGroupId,
      attempt.status,
      attempt.exitCode,
      attempt.tree,
      attempt.afterTree,
      attempt.logPath,
      attempt.logDigest,
      attempt.termination,
      attempt.evidenceComplete ? 1 : 0,
      attempt.cleanupVerified ? 1 : 0,
      attempt.cleanupError,
      JSON.stringify(attempt.failureLines),
      attempt.isActive ? 1 : 0,
      attempt.startedAt,
      attempt.finishedAt,
      attempt.resolvedAt,
    );
  }

  const upsertSession = database.prepare(
    `INSERT INTO task_sessions (
      task_id, session_id, role, session_file, start_bytes, intervals_json,
      observations_file, phase, reason, actual_provider, actual_model,
      actual_model_source, observed_family, thinking_level, provider_thinking_level,
      model_evidence_run_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(task_id, session_id) DO UPDATE SET
      session_file = excluded.session_file,
      intervals_json = excluded.intervals_json,
      observations_file = excluded.observations_file,
      actual_provider = excluded.actual_provider,
      actual_model = excluded.actual_model,
      actual_model_source = excluded.actual_model_source,
      observed_family = excluded.observed_family,
      thinking_level = excluded.thinking_level,
      provider_thinking_level = excluded.provider_thinking_level,
      model_evidence_run_id = excluded.model_evidence_run_id`,
  );
  for (const session of snapshot.sessions) {
    upsertSession.run(
      snapshot.id,
      session.sessionId,
      session.role,
      session.sessionFile,
      session.startBytes,
      JSON.stringify(session.intervals),
      session.observationsFile,
      session.phase,
      session.reason,
      session.actualProvider,
      session.actualModel,
      session.actualModelSource,
      session.observedFamily,
      session.thinkingLevel,
      session.providerThinkingLevel,
      session.modelEvidenceRunId,
    );
  }
}

function writeTaskEvents(database: DatabaseSync, snapshot: TaskSnapshot): void {
  const insertEvent = database.prepare(
    `INSERT OR IGNORE INTO task_events (
      task_id, event_id, kind, operation_id, role, run_id, session_id,
      requires_delivery, delivered_at, payload_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const event of snapshot.history) {
    if (event.seq !== undefined) {
      continue;
    }
    const eventId = event.eventId ?? randomUUID();
    event.eventId = eventId;
    insertEvent.run(
      snapshot.id,
      eventId,
      event.kind,
      event.operationId ?? null,
      event.role ?? null,
      event.runId ?? null,
      event.sessionId ?? null,
      0,
      null,
      JSON.stringify(event.payload),
      event.createdAt,
    );
  }

  const upsertNotification = database.prepare(
    `INSERT INTO task_events (
      task_id, event_id, kind, operation_id, role, run_id, session_id,
      requires_delivery, delivered_at, payload_json, created_at
    ) VALUES (?, ?, 'workflow_notification', NULL, NULL, ?, NULL, 1, ?, ?, ?)
    ON CONFLICT(event_id) DO UPDATE SET
      delivered_at = COALESCE(task_events.delivered_at, excluded.delivered_at),
      payload_json = excluded.payload_json`,
  );
  const keepNotificationIds = new Set<string>();
  for (const notice of snapshot.notifications) {
    keepNotificationIds.add(notice.id);
    upsertNotification.run(
      snapshot.id,
      notice.id,
      notice.runId,
      notice.deliveredAt,
      JSON.stringify({
        status: notice.status,
        verdict: notice.verdict,
        reportPath: notice.reportPath,
      }),
      notice.createdAt,
    );
  }
  const existingDeliverables = database
    .prepare('SELECT event_id FROM task_events WHERE task_id = ? AND requires_delivery = 1')
    .all(snapshot.id) as { event_id: string }[];
  for (const existing of existingDeliverables) {
    if (!keepNotificationIds.has(existing.event_id)) {
      database
        .prepare(
          'DELETE FROM task_events WHERE task_id = ? AND event_id = ? AND requires_delivery = 1',
        )
        .run(snapshot.id, existing.event_id);
    }
  }
}

export function writeTaskAggregateToDatabase(database: DatabaseSync, snapshot: TaskSnapshot): void {
  writeTaskHeaderRow(database, snapshot);
  writeRunsAndDispatchRows(database, snapshot);
  writeDecisionsAndApprovals(database, snapshot);
  writeChecksAndSessions(database, snapshot);
  writeTaskEvents(database, snapshot);
}
