import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

import { getCurrentTimestamp } from '#base/clock';
import { assertCondition } from '#base/errors';
import { getTaskStableDigest } from '#base/projection';
import type { NotificationRecord, TaskSnapshot } from '#base/types';
import { hasGitCommit } from '#git/client';

import { readTaskAggregate } from './sqlite-reader.ts';
import {
  closeAllTaskDatabases,
  closeTaskDatabase,
  getNotifySignalPath,
  getPooledDatabase,
  getSnapshotJsonPath,
  getStateDbPath,
  resolveTaskDir,
  writeNotifySignal,
  writeReadonlySnapshot,
} from './sqlite-schema.ts';
import { writeTaskAggregateToDatabase } from './sqlite-writer.ts';

export {
  closeAllTaskDatabases,
  closeTaskDatabase,
  getNotifySignalPath,
  getSnapshotJsonPath,
  getStateDbPath,
  resolveTaskDir,
};

export function createTaskStore(snapshot: TaskSnapshot): TaskSnapshot {
  const taskDir = resolve(snapshot.taskDir);
  mkdirSync(taskDir, { recursive: true, mode: 0o700 });
  const dbPath = getStateDbPath(taskDir);
  assertCondition(!existsSync(dbPath), 'task_already_exists');
  assertCondition(hasGitCommit(snapshot.repo, snapshot.base), 'base_commit_missing');

  const initial: TaskSnapshot = {
    ...snapshot,
    taskDir: realpathSync(taskDir),
    repo: realpathSync(snapshot.repo),
    revision: 1,
  };

  const database = getPooledDatabase(initial.taskDir, true);
  let inTransaction = false;
  try {
    database.exec('BEGIN IMMEDIATE');
    inTransaction = true;
    writeTaskAggregateToDatabase(database, initial);
    database.exec('COMMIT');
    inTransaction = false;
  } catch (error) {
    if (inTransaction) {
      try {
        database.exec('ROLLBACK');
      } catch {
        // 忽略回滚错误，保留原始异常。
      }
    }
    throw error;
  }
  writeReadonlySnapshot(initial.taskDir, initial);
  writeNotifySignal(initial.taskDir, initial.revision);
  return readTaskAggregate(database, initial.taskDir);
}

export function loadTask(taskDirOrFile: string): TaskSnapshot {
  const taskDir = resolveTaskDir(taskDirOrFile);
  const database = getPooledDatabase(taskDir, false);
  return readTaskAggregate(database, taskDir);
}

export function updateTaskInTransaction<T>(
  taskDirOrFile: string,
  mutator: (draft: TaskSnapshot) => T,
  options: { expectedRevision?: number } = {},
): { task: TaskSnapshot; result: T } {
  const taskDir = resolveTaskDir(taskDirOrFile);
  const database = getPooledDatabase(taskDir, false);
  let committedSnapshot!: TaskSnapshot;
  let result!: T;
  let snapshotChanged = false;
  let stableChanged = false;
  let inTransaction = false;

  try {
    database.exec('BEGIN IMMEDIATE');
    inTransaction = true;
    const draft = readTaskAggregate(database, taskDir);
    if (options.expectedRevision !== undefined && draft.revision !== options.expectedRevision) {
      assertCondition(false, 'task_revision_conflict');
    }
    const serializedBefore = JSON.stringify(draft);
    const stableDigestBefore = getTaskStableDigest(draft);
    result = mutator(draft);
    stableChanged = getTaskStableDigest(draft) !== stableDigestBefore;
    snapshotChanged = JSON.stringify(draft) !== serializedBefore;

    if (snapshotChanged) {
      draft.revision += 1;
      draft.updatedAt = getCurrentTimestamp();
      writeTaskAggregateToDatabase(database, draft);
    }

    database.exec('COMMIT');
    inTransaction = false;
    committedSnapshot = snapshotChanged ? readTaskAggregate(database, taskDir) : draft;
  } catch (error) {
    if (inTransaction) {
      try {
        database.exec('ROLLBACK');
      } catch {
        // 忽略回滚异常。
      }
    }
    throw error;
  }

  if (snapshotChanged) {
    if (stableChanged) {
      writeReadonlySnapshot(committedSnapshot.taskDir, committedSnapshot);
    }
    writeNotifySignal(committedSnapshot.taskDir, committedSnapshot.revision);
  }
  return { task: committedSnapshot, result };
}

export function listPendingTaskEvents(taskDirOrFile: string): NotificationRecord[] {
  const taskDir = resolveTaskDir(taskDirOrFile);
  const database = getPooledDatabase(taskDir, false);
  const rows = database
    .prepare(
      `SELECT event_id, run_id, payload_json, created_at, delivered_at
       FROM task_events
       WHERE requires_delivery = 1 AND delivered_at IS NULL
       ORDER BY sequence ASC`,
    )
    .all() as Record<string, unknown>[];
  return rows.map((row) => {
    const payload = JSON.parse(row.payload_json as string) as {
      status?: string;
      verdict?: NotificationRecord['verdict'];
      reportPath?: string | null;
    };
    return {
      id: row.event_id as string,
      runId: (row.run_id as string) ?? '',
      status: payload.status ?? 'unknown',
      verdict: payload.verdict ?? null,
      reportPath: payload.reportPath ?? null,
      createdAt: row.created_at as string,
      deliveredAt: (row.delivered_at as string | null) ?? null,
    };
  });
}

export function markTaskEventsDelivered(taskDirOrFile: string, eventIds: readonly string[]): void {
  if (eventIds.length === 0) {
    return;
  }
  const taskDir = resolveTaskDir(taskDirOrFile);
  const database = getPooledDatabase(taskDir, false);
  const now = getCurrentTimestamp();
  let inTransaction = false;
  let updatedCount = 0;
  try {
    database.exec('BEGIN IMMEDIATE');
    inTransaction = true;
    const statement = database.prepare(
      'UPDATE task_events SET delivered_at = ? WHERE event_id = ? AND requires_delivery = 1 AND delivered_at IS NULL',
    );
    for (const eventId of eventIds) {
      const outcome = statement.run(now, eventId);
      updatedCount += Number(outcome.changes);
    }
    database.exec('COMMIT');
    inTransaction = false;
  } catch (error) {
    if (inTransaction) {
      try {
        database.exec('ROLLBACK');
      } catch {
        // 忽略。
      }
    }
    throw error;
  }
  if (updatedCount > 0) {
    const latest = readTaskAggregate(database, taskDir);
    writeReadonlySnapshot(latest.taskDir, latest);
    writeNotifySignal(latest.taskDir, latest.revision);
  }
}
