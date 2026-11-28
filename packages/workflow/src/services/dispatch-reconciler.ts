import { getCurrentTimestamp } from '#base/clock';
import { assertCondition } from '#base/errors';
import { DISPATCH_HISTORY_KINDS, type TaskSnapshot } from '#base/types';
import { formatDispatchMarker, isDispatchPending } from '#domain/gates';
import type { AgentRuntimeHandle } from '#ports/agent-runtime';
import { loadTask, updateTaskInTransaction } from '#store/sqlite-store';

import {
  READONLY_PARALLEL_ROLES,
  resolveAgentRuntime,
  type DispatchContextOptions,
  type ReconcileResult,
} from './dispatch-helpers.ts';
import { assertMainSessionOwner } from './task-service.ts';

export async function reconcilePendingDispatch(
  options: DispatchContextOptions,
): Promise<ReconcileResult> {
  const task = loadTask(options.taskDir);
  assertMainSessionOwner(task, options.mainSessionId);
  const operation = task.entry.operation;
  if (!operation || !isDispatchPending(operation)) {
    return { resolved: false, reason: 'no_pending_dispatch' };
  }

  const runtime = resolveAgentRuntime(options);

  if (operation.phase !== 'send_prompt') {
    const recordedPane = task.entry.panes[operation.role];
    const trackedPaneId =
      recordedPane &&
      recordedPane.created &&
      !recordedPane.closed &&
      recordedPane.operationId === operation.id
        ? recordedPane.pane
        : undefined;
    const orphanPaneId = operation.createdPaneId ?? trackedPaneId;
    if (orphanPaneId) {
      await runtime.closePaneIfUnused({
        paneId: orphanPaneId,
        mainPaneId: options.mainPane,
        allowEmptyOrphan: true,
      });
    }
    updateTaskInTransaction(task.taskDir, (draft) => {
      assertMainSessionOwner(draft, options.mainSessionId);
      const current = draft.entry.operation;
      if (!current || current.id !== operation.id || !isDispatchPending(current)) {
        return;
      }
      if (draft.entry.panes[operation.role]?.operationId === operation.id) {
        draft.entry.panes[operation.role]!.closed = true;
      }
      const now = getCurrentTimestamp();
      current.status = 'aborted_no_prompt_sent';
      current.resolvedBy = 'no_prompt_sent';
      current.resolvedAt = now;
      draft.history.push({
        kind: 'dispatch_aborted_before_send',
        operationId: operation.id,
        role: operation.role,
        sessionId: options.mainSessionId,
        payload: { phase: operation.phase, error: operation.error ?? null },
        createdAt: now,
      });
    });
    return {
      resolved: true,
      outcome: 'aborted_before_send',
      message: '上次派发在发指令前已中断，已自动清理空状态，可以重新派发。',
    };
  }

  const run = operation.runId
    ? task.runs.find((item) => item.role === operation.role && item.runId === operation.runId)
    : undefined;
  if (!run) {
    return { resolved: false, reason: 'dispatch_run_missing' };
  }

  const hasHistory = task.history.some(
    (item) =>
      item.operationId === operation.id &&
      (DISPATCH_HISTORY_KINDS as readonly string[]).includes(item.kind) &&
      item.role === operation.role &&
      item.runId === run.runId &&
      item.sessionId === run.sessionId,
  );
  if (!hasHistory) {
    return { resolved: false, reason: 'dispatch_history_missing' };
  }

  const descriptor = task.agents[operation.role];
  const paneId = run.paneId ?? descriptor?.pane ?? task.entry.panes[operation.role]?.pane;
  const handle: AgentRuntimeHandle = {
    agentName: run.agentName ?? descriptor?.name ?? '',
    paneId,
    sessionId: run.sessionId,
    sessionFile: run.sessionFile,
  };

  const marker = formatDispatchMarker(operation.id, run.runId);
  if (await runtime.hasPromptReceipt(handle, marker, run.offsetBytes)) {
    updateTaskInTransaction(task.taskDir, (draft) => {
      assertMainSessionOwner(draft, options.mainSessionId);
      const current = draft.entry.operation;
      if (!current || current.id !== operation.id || !isDispatchPending(current)) {
        return;
      }
      const now = getCurrentTimestamp();
      current.status = 'sent';
      current.resolvedBy = 'transcript_receipt';
      current.resolvedAt = now;
      draft.history.push({
        kind: 'dispatch_confirmed_by_receipt',
        operationId: operation.id,
        role: operation.role,
        runId: run.runId,
        sessionId: run.sessionId,
        payload: { marker },
        createdAt: now,
      });
    });
    return {
      resolved: true,
      outcome: 'confirmed_sent',
      message: '在子会话日志里找到了本次指令的送达标记，已确认为发送成功。',
    };
  }

  const presence = await runtime.inspectAgentStatus(handle);
  if (presence === 'exited') {
    if (operation.createdPane && paneId) {
      await runtime.closePaneIfUnused({
        paneId,
        expectedAgentName: handle.agentName,
        expectedSessionFile: run.sessionFile,
        mainPaneId: options.mainPane,
        allowEmptyOrphan: true,
      });
    }
    updateTaskInTransaction(task.taskDir, (draft) => {
      assertMainSessionOwner(draft, options.mainSessionId);
      const current = draft.entry.operation;
      if (!current || current.id !== operation.id || !isDispatchPending(current)) {
        return;
      }
      const targetRun = draft.runs.find((item) => item.runId === run.runId);
      const now = getCurrentTimestamp();
      if (targetRun && targetRun.status === 'running') {
        targetRun.status = 'cancelled';
        targetRun.cancelledAt = now;
      }
      if (draft.writer?.runId === run.runId) {
        draft.writer = null;
      }
      if (draft.entry.panes[operation.role]?.operationId === operation.id) {
        draft.entry.panes[operation.role]!.closed = true;
      }
      if (current.incrementedReworks && draft.entry.reworks > 0) {
        draft.entry.reworks -= 1;
      }
      current.status = 'aborted_no_prompt_sent';
      current.resolvedBy = 'auto_compensated';
      current.resolvedAt = now;
      draft.history.push({
        kind: 'dispatch_auto_compensated',
        operationId: operation.id,
        role: operation.role,
        runId: run.runId,
        sessionId: options.mainSessionId,
        payload: { reason: 'agent_exited_without_receipt' },
        createdAt: now,
      });
    });
    return {
      resolved: true,
      outcome: 'auto_compensated',
      message: '子代理已退出且日志里没有收到指令，已自动撤销该空轮次并释放写权限。',
    };
  }

  return {
    resolved: false,
    reason:
      'agent_alive_without_receipt: 子代理仍在运行且日志里尚未出现送达标记，请人工核对后再解除',
  };
}

export function resolveUncertainDispatchByUser(params: {
  taskDir: string;
  mainSessionId: string;
  markAs: 'sent' | 'aborted';
}): TaskSnapshot {
  const { task } = updateTaskInTransaction(params.taskDir, (draft) => {
    assertMainSessionOwner(draft, params.mainSessionId);
    const operation = draft.entry.operation;
    assertCondition(operation && isDispatchPending(operation), 'dispatch_recovery_not_required');
    const now = getCurrentTimestamp();
    if (params.markAs === 'aborted') {
      if (operation.runId) {
        const target = draft.runs.find((item) => item.runId === operation.runId);
        if (target && target.status === 'running') {
          target.status = 'cancelled';
          target.cancelledAt = now;
        }
        if (draft.writer?.runId === operation.runId) {
          draft.writer = null;
        }
      }
      if (operation.incrementedReworks && draft.entry.reworks > 0) {
        draft.entry.reworks -= 1;
      }
      operation.status = 'aborted_no_prompt_sent';
    } else {
      assertCondition(
        !draft.runs.some(
          (item) =>
            item.status === 'running' &&
            item.runId !== operation.runId &&
            !READONLY_PARALLEL_ROLES.has(item.role),
        ),
        'finish_running_runs_before_recovery',
      );
      operation.status = 'sent';
    }
    operation.resolvedBy = 'user_confirmed';
    operation.resolvedAt = now;
    draft.history.push({
      kind: 'dispatch_resolved_by_user',
      operationId: operation.id,
      role: operation.role,
      runId: operation.runId,
      sessionId: params.mainSessionId,
      payload: { markAs: params.markAs },
      createdAt: now,
    });
  });
  return task;
}
