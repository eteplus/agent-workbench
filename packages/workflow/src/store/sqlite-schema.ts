import { statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { assertCondition } from '#base/errors';
import { writeFileAtomically } from '#base/fs';
import type { TaskSnapshot } from '#base/types';

export const SCHEMA_VERSION = 2;
const MAX_POOLED_CONNECTIONS = 32;

const SCHEMA_SQL = `
PRAGMA user_version = ${SCHEMA_VERSION};

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  task_directory TEXT NOT NULL,
  repository_root TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  goal TEXT NOT NULL,
  stage TEXT NOT NULL,
  stop_status TEXT,
  stop_reason TEXT,
  status TEXT NOT NULL,
  flow_template TEXT NOT NULL,
  workspace_mode TEXT NOT NULL DEFAULT 'shared',
  worktree_path TEXT,
  worktree_branch TEXT,
  allowed_paths_json TEXT NOT NULL,
  scope_evidence_json TEXT NOT NULL,
  constraints_json TEXT NOT NULL,
  checks_json TEXT NOT NULL,
  policy_json TEXT NOT NULL,
  agents_json TEXT NOT NULL,
  git_start_json TEXT NOT NULL,
  baseline_json TEXT,
  diff_artifacts_json TEXT,
  delivery_result_json TEXT,
  checkpoint_json TEXT,
  artifact_retention TEXT NOT NULL,
  artifact_cleanup_json TEXT,
  main_session_id TEXT,
  handoff_from_session_id TEXT,
  handoff_started_at TEXT,
  writer_run_id TEXT,
  writer_session_id TEXT,
  writer_acquired_at TEXT,
  active_operation_id TEXT,
  active_main_review_id TEXT,
  rework_count INTEGER NOT NULL DEFAULT 0,
  revalidation_json TEXT,
  panes_json TEXT NOT NULL DEFAULT '{}',
  replacements_json TEXT NOT NULL DEFAULT '{}',
  nudges_json TEXT NOT NULL DEFAULT '{}',
  retired_sessions_json TEXT NOT NULL DEFAULT '[]',
  cleanup_state_json TEXT,
  delivered_at TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_runs (
  run_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  generation INTEGER NOT NULL,
  status TEXT NOT NULL,
  verdict TEXT,
  phase TEXT NOT NULL,
  reason TEXT NOT NULL,
  result_reason TEXT,
  thinking_level TEXT NOT NULL,
  session_id TEXT NOT NULL,
  session_file TEXT NOT NULL,
  offset_bytes INTEGER NOT NULL,
  prefix_hash TEXT NOT NULL,
  report_path TEXT NOT NULL,
  pane_id TEXT,
  agent_name TEXT,
  initial_tree_hash TEXT NOT NULL,
  result_tree_hash TEXT,
  report_digest TEXT,
  session_length INTEGER,
  session_digest TEXT,
  implementation_run_id TEXT,
  implementation_evidence_json TEXT,
  model_evidence_json TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  cancelled_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_task_runs_task_role_generation
  ON task_runs(task_id, role, generation DESC, started_at DESC);

CREATE TABLE IF NOT EXISTS dispatch_operations (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  step TEXT NOT NULL,
  run_id TEXT,
  incremented_reworks INTEGER NOT NULL DEFAULT 0,
  created_pane INTEGER NOT NULL DEFAULT 0,
  created_pane_id TEXT,
  error_message TEXT,
  resolved_by TEXT,
  resolved_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dispatch_operations_task_updated
  ON dispatch_operations(task_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS task_reviews (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  implementation_run_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  reviewer_run_id TEXT,
  reviewer_session_id TEXT NOT NULL,
  verdict TEXT NOT NULL,
  reason TEXT NOT NULL,
  tree_hash TEXT NOT NULL,
  diff_patch_path TEXT,
  diff_sha256 TEXT,
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_reviews_task_implementation
  ON task_reviews(task_id, implementation_run_id, recorded_at DESC);

CREATE TABLE IF NOT EXISTS task_decisions (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  question TEXT NOT NULL,
  recommendation TEXT,
  options_json TEXT,
  recommended_option TEXT,
  status TEXT NOT NULL,
  answer TEXT,
  answer_kind TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (task_id, id)
);

CREATE TABLE IF NOT EXISTS task_approvals (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  run_id TEXT,
  tree_hash TEXT,
  allowed_paths_json TEXT,
  git_state_json TEXT,
  action_digest TEXT,
  evidence_json TEXT,
  source TEXT,
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_approvals_task_kind
  ON task_approvals(task_id, kind, recorded_at DESC);

CREATE TABLE IF NOT EXISTS check_attempts (
  attempt_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  check_name TEXT NOT NULL,
  owner_pid INTEGER NOT NULL,
  owner_started_at TEXT,
  process_group_id INTEGER,
  status TEXT NOT NULL,
  exit_code INTEGER,
  before_tree_hash TEXT NOT NULL,
  after_tree_hash TEXT,
  log_path TEXT NOT NULL,
  log_digest TEXT,
  termination TEXT,
  evidence_complete INTEGER NOT NULL DEFAULT 0,
  cleanup_verified INTEGER NOT NULL DEFAULT 0,
  cleanup_error TEXT,
  failure_lines_json TEXT NOT NULL DEFAULT '[]',
  is_active INTEGER NOT NULL DEFAULT 1,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_check_attempts_task_active
  ON check_attempts(task_id, is_active, started_at DESC);

CREATE TABLE IF NOT EXISTS task_sessions (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  session_file TEXT,
  start_bytes INTEGER NOT NULL DEFAULT 0,
  intervals_json TEXT NOT NULL DEFAULT '[]',
  observations_file TEXT,
  phase TEXT NOT NULL,
  reason TEXT NOT NULL,
  actual_provider TEXT,
  actual_model TEXT,
  actual_model_source TEXT NOT NULL DEFAULT 'unknown',
  observed_family TEXT,
  thinking_level TEXT,
  provider_thinking_level TEXT,
  model_evidence_run_id TEXT,
  PRIMARY KEY (task_id, session_id)
);

CREATE TABLE IF NOT EXISTS task_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  operation_id TEXT,
  role TEXT,
  run_id TEXT,
  session_id TEXT,
  requires_delivery INTEGER NOT NULL DEFAULT 0,
  delivered_at TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_events_pending_delivery
  ON task_events(task_id, requires_delivery, delivered_at, sequence);
`;

type PooledConnection = {
  database: DatabaseSync;
  dbPath: string;
  inode: number;
  device: number;
  lastUsed: number;
};

const connectionPool = new Map<string, PooledConnection>();
let exitHookRegistered = false;

function ensureExitHook(): void {
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once('exit', () => {
      closeAllTaskDatabases();
    });
  }
}

function configureDatabasePragmas(database: DatabaseSync, initializeSchema: boolean): void {
  database.exec('PRAGMA busy_timeout = 5000;');
  database.exec(
    'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;',
  );
  if (initializeSchema) {
    database.exec(SCHEMA_SQL);
  }
}

function evictOldestConnectionIfNeeded(): void {
  if (connectionPool.size < MAX_POOLED_CONNECTIONS) {
    return;
  }
  let oldestKey: string | undefined;
  let oldestTime = Number.POSITIVE_INFINITY;
  for (const [key, entry] of connectionPool.entries()) {
    if (entry.lastUsed < oldestTime) {
      oldestTime = entry.lastUsed;
      oldestKey = key;
    }
  }
  if (oldestKey !== undefined) {
    const entry = connectionPool.get(oldestKey);
    connectionPool.delete(oldestKey);
    try {
      entry?.database.close();
    } catch {
      // 忽略已关闭连接。
    }
  }
}

export function getPooledDatabase(taskDir: string, initializeSchema = false): DatabaseSync {
  ensureExitHook();
  const dbPath = getStateDbPath(taskDir);

  if (!initializeSchema) {
    const fileStat = statSync(dbPath, { throwIfNoEntry: false });
    assertCondition(Boolean(fileStat), 'task_state_missing: 找不到任务数据库 state.db');
    const cached = connectionPool.get(dbPath);
    if (cached && cached.inode === fileStat!.ino && cached.device === fileStat!.dev) {
      cached.lastUsed = Date.now();
      return cached.database;
    }
    if (cached) {
      connectionPool.delete(dbPath);
      try {
        cached.database.close();
      } catch {
        // 忽略陈旧连接关闭错误。
      }
    }
  }

  evictOldestConnectionIfNeeded();
  const database = new DatabaseSync(dbPath);
  try {
    configureDatabasePragmas(database, initializeSchema);
    const fileStat = statSync(dbPath);
    connectionPool.set(dbPath, {
      database,
      dbPath,
      inode: fileStat.ino,
      device: fileStat.dev,
      lastUsed: Date.now(),
    });
    return database;
  } catch (error) {
    try {
      database.close();
    } catch {
      // 忽略。
    }
    throw error;
  }
}

export function closeTaskDatabase(taskDirOrFile: string): void {
  const dbPath = getStateDbPath(taskDirOrFile);
  const cached = connectionPool.get(dbPath);
  if (cached) {
    connectionPool.delete(dbPath);
    try {
      cached.database.close();
    } catch {
      // 忽略。
    }
  }
}

export function closeAllTaskDatabases(): void {
  for (const [key, entry] of connectionPool.entries()) {
    connectionPool.delete(key);
    try {
      entry.database.close();
    } catch {
      // 忽略。
    }
  }
}

export function resolveTaskDir(taskDirOrFile: string): string {
  const target = resolve(taskDirOrFile);
  if (
    target.endsWith('/task.json') ||
    target.endsWith('/state.db') ||
    target.endsWith('/.notify')
  ) {
    return dirname(target);
  }
  return target;
}

export function getStateDbPath(taskDirOrFile: string): string {
  return resolve(resolveTaskDir(taskDirOrFile), 'state.db');
}

export function getSnapshotJsonPath(taskDirOrFile: string): string {
  return resolve(resolveTaskDir(taskDirOrFile), 'task.json');
}

export function getNotifySignalPath(taskDirOrFile: string): string {
  return resolve(resolveTaskDir(taskDirOrFile), '.notify');
}

export function writeReadonlySnapshot(taskDir: string, snapshot: TaskSnapshot): void {
  writeFileAtomically(
    getSnapshotJsonPath(taskDir),
    `${JSON.stringify(snapshot, null, 2)}\n`,
    0o600,
  );
}

export function writeNotifySignal(taskDir: string, revision: number): void {
  writeFileAtomically(getNotifySignalPath(taskDir), `${revision}\n`, 0o600);
}
