import { hashJson } from './crypto.ts';
import type { TaskSnapshot } from './types.ts';

export function getTaskStableProjection(
  task: TaskSnapshot,
): Omit<TaskSnapshot, 'sessions' | 'history' | 'updatedAt' | 'revision'> {
  const {
    sessions: _sessions,
    history: _history,
    updatedAt: _updatedAt,
    revision: _revision,
    ...stable
  } = task;
  return stable;
}

export function getTaskStableDigest(task: TaskSnapshot): string {
  return hashJson(getTaskStableProjection(task));
}
