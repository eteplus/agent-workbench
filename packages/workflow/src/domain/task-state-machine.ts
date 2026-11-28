import { WorkflowError } from '#base/errors';
import type {
  ChildRole,
  ReviewVerdict,
  RunTerminalStatus,
  StopStatus,
  TaskSnapshot,
  TaskStage,
  TaskStatus,
} from '#base/types';

export type TaskStageEvent =
  | { type: 'implementation_finished'; status: RunTerminalStatus }
  | { type: 'review_recorded'; verdict: ReviewVerdict }
  | { type: 'baseline_satisfied_waiting_approval' }
  | { type: 'dispatch_started'; role: ChildRole }
  | { type: 'revalidation_confirmed' }
  | { type: 'delivery_completed' }
  | { type: 'task_stopped'; stopStatus: StopStatus };

export function deriveLegacyTaskStatus(
  stage: TaskStage,
  stopStatus?: StopStatus | null,
): TaskStatus {
  if (stage === 'stopped') {
    return stopStatus ?? 'cancelled';
  }
  if (stage === 'delivered') {
    return 'ready';
  }
  return 'working';
}

export function transitionTaskStage(currentStage: TaskStage, event: TaskStageEvent): TaskStage {
  if (currentStage === 'delivered' || currentStage === 'stopped') {
    throw new WorkflowError('task_already_terminal', '任务已处于终态，不能继续流转');
  }

  switch (event.type) {
    case 'task_stopped':
      return 'stopped';

    case 'revalidation_confirmed':
      return 'active';

    case 'dispatch_started':
      if (
        (currentStage === 'in_review' || currentStage === 'awaiting_approval') &&
        event.role !== 'implementer'
      ) {
        return currentStage;
      }
      return 'active';

    case 'implementation_finished':
      return event.status === 'done' ? 'in_review' : 'active';

    case 'review_recorded':
      if (event.verdict === 'pass') {
        return 'awaiting_approval';
      }
      if (event.verdict === 'rework') {
        return 'active';
      }
      return 'escalated';

    case 'baseline_satisfied_waiting_approval':
      if (currentStage === 'escalated') {
        throw new WorkflowError('invalid_stage_transition', '升级待决状态不能直接进入待批准');
      }
      return 'awaiting_approval';

    case 'delivery_completed':
      if (currentStage === 'escalated') {
        throw new WorkflowError('invalid_stage_transition', '升级待决状态不能直接完成交付');
      }
      return 'delivered';
  }
}

export function applyTaskStageTransition(task: TaskSnapshot, event: TaskStageEvent): TaskStage {
  const nextStage = transitionTaskStage(task.stage, event);
  task.stage = nextStage;
  if (event.type === 'task_stopped') {
    task.stopStatus = event.stopStatus;
  } else {
    task.stopStatus = null;
  }
  task.status = deriveLegacyTaskStatus(nextStage, task.stopStatus);
  return nextStage;
}
