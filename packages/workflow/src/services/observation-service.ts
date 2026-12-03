import type { SessionLogEntry } from '#adapters/pi-herdr/pi-session-usage';
import {
  extractResponseEvidence,
  type AssistantMessageLike,
} from '#adapters/pi-herdr/provider-request-observer';
import { getCurrentTimestamp } from '#base/clock';
import { hashJson } from '#base/crypto';
import type { ModelEvidence, NotificationRecord, RunRecord, TaskSnapshot } from '#base/types';
import { verifyRunEvidence } from '#domain/gates';
import { guessModelFamily, isKnownModelName } from '#domain/profile';
import {
  listPendingTaskEvents,
  markTaskEventsDelivered,
  updateTaskInTransaction,
} from '#store/sqlite-store';

export * from '#adapters/pi-herdr/pi-session-usage';
export * from '#adapters/pi-herdr/provider-request-observer';

export function createInitialModelEvidence(params: {
  runId: string;
  sessionId: string;
  expectedResponseModel?: string | null;
  family?: string | null;
}): ModelEvidence {
  return {
    runId: params.runId,
    sessionId: params.sessionId,
    models: [],
    issues: [],
    observations: 0,
    actualModelSource: 'unknown',
    expectedResponseModel: params.expectedResponseModel ?? null,
    family: params.family ?? null,
    frozen: false,
    valid: false,
  };
}

export function recordAssistantObservation(params: {
  taskDir: string;
  sessionId: string;
  role: string;
  runBinding?: {
    runId: string;
    role: string;
    sessionId: string;
    unattributed?: boolean;
  } | null;
  message: AssistantMessageLike;
  expectedResponseModel?: string | null;
  family?: string | null;
}): void {
  const evidence = extractResponseEvidence(params.message);
  const actualProvider =
    typeof params.message.provider === 'string' ? params.message.provider : null;
  const inferredFamily = evidence.actualModel
    ? guessModelFamily(actualProvider, evidence.actualModel) || null
    : null;
  const observedFamily =
    evidence.actualModel &&
    params.expectedResponseModel &&
    evidence.actualModel === params.expectedResponseModel
      ? (params.family ?? inferredFamily)
      : inferredFamily;

  updateTaskInTransaction(params.taskDir, (draft) => {
    const session = draft.sessions.find((item) => item.sessionId === params.sessionId);
    if (session) {
      session.actualProvider = actualProvider;
      session.actualModel = evidence.actualModel;
      session.actualModelSource = evidence.actualModelSource;
      session.thinkingLevel = evidence.thinkingLevel;
      session.providerThinkingLevel = evidence.providerThinkingLevel;
      session.observedFamily = observedFamily ?? session.observedFamily;
    }

    if (!params.runBinding) {
      return;
    }
    const run = draft.runs.find(
      (item) =>
        item.runId === params.runBinding!.runId && item.sessionId === params.runBinding!.sessionId,
    );
    if (!run) {
      return;
    }
    const modelEvidence =
      run.modelEvidence ??
      createInitialModelEvidence({
        runId: run.runId,
        sessionId: run.sessionId,
        expectedResponseModel: params.expectedResponseModel ?? null,
        family: params.family ?? null,
      });
    if (modelEvidence.frozen) {
      return;
    }
    modelEvidence.observations += 1;
    if (params.runBinding.unattributed) {
      if (!modelEvidence.issues.includes('unattributed_assistant_response')) {
        modelEvidence.issues.push('unattributed_assistant_response');
      }
    }
    if (!evidence.actualModel || !isKnownModelName(evidence.actualModel)) {
      if (!modelEvidence.issues.includes('missing_response_model')) {
        modelEvidence.issues.push('missing_response_model');
      }
    } else {
      modelEvidence.actualModelSource = 'assistant.responseModel';
      if (!modelEvidence.models.includes(evidence.actualModel)) {
        modelEvidence.models.push(evidence.actualModel);
      }
      if (
        modelEvidence.models.length > 1 &&
        !modelEvidence.issues.includes('mixed_response_models')
      ) {
        modelEvidence.issues.push('mixed_response_models');
      }
      if (
        modelEvidence.expectedResponseModel &&
        evidence.actualModel !== modelEvidence.expectedResponseModel &&
        !modelEvidence.issues.includes('unexpected_response_model')
      ) {
        modelEvidence.issues.push('unexpected_response_model');
      }
      if (!modelEvidence.family && observedFamily) {
        modelEvidence.family = observedFamily;
      }
    }
    modelEvidence.valid =
      modelEvidence.observations > 0 &&
      modelEvidence.models.length === 1 &&
      modelEvidence.issues.length === 0;
    run.modelEvidence = modelEvidence;
    if (session) {
      session.modelEvidenceRunId = run.runId;
    }
  });
}

export function freezeRunModelEvidence(task: TaskSnapshot, run: RunRecord): void {
  const agent = task.agents[run.role];
  const modelEvidence =
    run.modelEvidence ??
    createInitialModelEvidence({
      runId: run.runId,
      sessionId: run.sessionId,
      expectedResponseModel: agent?.expectedResponseModel ?? null,
      family: agent?.family ?? null,
    });
  if (
    modelEvidence.observations === 0 &&
    !modelEvidence.issues.includes('no_assistant_observations')
  ) {
    modelEvidence.issues.push('no_assistant_observations');
  }
  modelEvidence.valid =
    modelEvidence.observations > 0 &&
    modelEvidence.models.length === 1 &&
    modelEvidence.issues.length === 0;
  modelEvidence.frozen = true;
  run.modelEvidence = modelEvidence;
}

export function recordAgentNotice(
  taskDir: string,
  runId: string,
  kind: 'agent_idle_without_finish' | 'agent_presence_unknown',
): boolean {
  const { result } = updateTaskInTransaction(taskDir, (draft) => {
    const run = draft.runs.find((item) => item.runId === runId);
    if (!run || run.status !== 'running') {
      return false;
    }
    const id = hashJson({ task: draft.id, runId, kind });
    if (!draft.notifications.some((item) => item.id === id)) {
      draft.notifications.push({
        id,
        runId,
        status: kind,
        verdict: null,
        reportPath: null,
        createdAt: getCurrentTimestamp(),
        deliveredAt: null,
      });
    }
    return true;
  });
  return result;
}

export function markNotificationsDelivered(taskDir: string, messageContent: unknown): void {
  const serialized = JSON.stringify(messageContent);
  const hasLegacyPrefix = serialized.includes('[workflow-event:');
  const hasStructuredHeading = serialized.includes('子任务更新：');
  if (!hasLegacyPrefix && !hasStructuredHeading) {
    return;
  }
  const pending = listPendingTaskEvents(taskDir);
  const matchedIds = pending
    .filter(
      (item) =>
        serialized.includes(`[workflow-event:${item.id}]`) ||
        (hasStructuredHeading &&
          serialized.includes(item.runId) &&
          (!item.reportPath || serialized.includes(item.reportPath))),
    )
    .map((item) => item.id);
  markTaskEventsDelivered(taskDir, matchedIds);
}

const verifiedTerminalRunCache = new Map<string, boolean>();

function isTerminalRunVerified(task: TaskSnapshot, run: RunRecord): boolean {
  const cacheKey = hashJson({
    taskId: task.id,
    runId: run.runId,
    status: run.status,
    tree: run.tree,
    reportDigest: run.reportDigest,
    sessionDigest: run.sessionDigest,
  });
  if (verifiedTerminalRunCache.has(cacheKey)) {
    return true;
  }
  verifyRunEvidence(task, run, 'terminal');
  if (verifiedTerminalRunCache.size >= 200) {
    const oldest = verifiedTerminalRunCache.keys().next().value;
    if (oldest !== undefined) {
      verifiedTerminalRunCache.delete(oldest);
    }
  }
  verifiedTerminalRunCache.set(cacheKey, true);
  return false;
}

export function collectTaskNotifications(
  taskDir: string,
  sessionEntries: readonly SessionLogEntry[] = [],
  stats?: { hits: number; misses: number },
): NotificationRecord[] {
  const deliveredEventIds = new Set(
    sessionEntries
      .filter(
        (entry) =>
          entry.type === 'custom' &&
          entry.customType === 'workflow-event-delivered' &&
          typeof entry.data?.eventId === 'string',
      )
      .map((entry) => entry.data!.eventId as string),
  );
  const userHistory =
    sessionEntries.length > 0
      ? JSON.stringify(
          sessionEntries.filter(
            (entry) => entry.type === 'message' && entry.message?.role === 'user',
          ),
        )
      : '';
  const { result } = updateTaskInTransaction(taskDir, (draft) => {
    const now = getCurrentTimestamp();
    if (deliveredEventIds.size > 0 || userHistory) {
      for (const event of draft.notifications) {
        if (
          !event.deliveredAt &&
          (deliveredEventIds.has(event.id) ||
            userHistory.includes(`[workflow-event:${event.id}]`) ||
            (userHistory.includes('子任务更新：') &&
              userHistory.includes(event.runId) &&
              (!event.reportPath || userHistory.includes(event.reportPath))))
        ) {
          event.deliveredAt = now;
        }
      }
    }
    const activeIds = new Set<string>();
    for (const run of draft.runs) {
      if (run.status === 'running') {
        for (const kind of ['agent_idle_without_finish', 'agent_presence_unknown']) {
          activeIds.add(hashJson({ task: draft.id, runId: run.runId, kind }));
        }
        const budget = draft.policy.runBudgetSeconds;
        if (
          typeof budget === 'number' &&
          budget > 0 &&
          Date.now() - Date.parse(run.startedAt) >= budget * 1000
        ) {
          const id = hashJson({ task: draft.id, runId: run.runId, budget });
          activeIds.add(id);
          if (!draft.notifications.some((item) => item.id === id)) {
            draft.notifications.push({
              id,
              runId: run.runId,
              status: 'time_budget_reached',
              verdict: null,
              reportPath: null,
              createdAt: now,
              deliveredAt: null,
            });
          }
        }
        continue;
      }

      if (draft.writer?.runId === run.runId) {
        draft.writer = null;
      }

      let status: string = run.status;
      let verified = false;
      try {
        const hit = isTerminalRunVerified(draft, run);
        if (stats) {
          if (hit) {
            stats.hits += 1;
          } else {
            stats.misses += 1;
          }
        }
        verified = true;
      } catch {
        status = 'invalid_evidence';
      }

      if (verified && run.status !== 'cancelled' && run.modelEvidence?.frozen !== true) {
        freezeRunModelEvidence(draft, run);
      }

      const id = hashJson({
        task: draft.id,
        runId: run.runId,
        status,
        tree: run.tree ?? null,
        report: run.reportDigest ?? null,
      });
      activeIds.add(id);
      if (!draft.notifications.some((item) => item.id === id)) {
        draft.notifications.push({
          id,
          runId: run.runId,
          status,
          verdict: run.verdict ?? null,
          reportPath: run.reportPath,
          createdAt: now,
          deliveredAt: null,
        });
      }
    }

    draft.notifications = draft.notifications.filter(
      (item) => item.deliveredAt !== null || activeIds.has(item.id),
    );
    return draft.notifications.filter(
      (item) => item.deliveredAt === null && activeIds.has(item.id),
    );
  });
  return result;
}
