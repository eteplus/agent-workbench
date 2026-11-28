import { createPiHerdrRuntime } from '#adapters/pi-herdr/pi-herdr-runtime';
import { hashJson } from '#base/crypto';
import { assertCondition } from '#base/errors';
import type { ChildRole, TaskSnapshot } from '#base/types';
import { getCurrentReviewerRun, getCurrentRunForRole, isMainReviewCurrent } from '#domain/gates';
import type { runBoundedCommand } from '#herdr/adapter';
import type { AgentRuntimePort } from '#ports/agent-runtime';
import { loadTask } from '#store/sqlite-store';

export const READONLY_PARALLEL_ROLES: ReadonlySet<ChildRole> = new Set(['researcher', 'tester']);
export const DEFAULT_SESSION_OBSERVE_TIMEOUT_MILLISECONDS = 15_000;

export type DispatchContextOptions = {
  taskDir: string;
  mainSessionId: string;
  mainSessionFile?: string;
  mainPane?: string | null;
  managed?: boolean;
  extensionPath?: string;
  runtime?: AgentRuntimePort;
  command?: typeof runBoundedCommand;
  delay?: (ms: number) => Promise<unknown>;
  observeAttempts?: number;
  sessionObserveTimeoutMilliseconds?: number;
};

export type DispatchOptions = {
  role: ChildRole;
  rework?: boolean;
  resume?: boolean;
  reason?: string;
};

export type DispatchResult = {
  status: 'dispatched';
  role: ChildRole;
  runId: string;
  sessionFile: string;
  reportPath: string;
  next: string;
};

export type ReconcileResult =
  | { resolved: false; reason: string }
  | {
      resolved: true;
      outcome: 'confirmed_sent' | 'auto_compensated' | 'aborted_before_send';
      message: string;
    };

export function resolveAgentRuntime(options: DispatchContextOptions): AgentRuntimePort {
  if (options.runtime) {
    return options.runtime;
  }
  return createPiHerdrRuntime({
    taskDirectory: options.taskDir,
    repositoryRoot: () => loadTask(options.taskDir).repo,
    managed: options.managed,
    command: options.command,
    delay: options.delay,
    observeAttempts: options.observeAttempts,
  });
}

export function buildDispatchContextHash(task: TaskSnapshot): string {
  return hashJson({
    stage: task.stage,
    status: task.status,
    deliveredAt: task.entry.deliveredAt,
    runs: task.runs.map((item) => ({
      role: item.role,
      runId: item.runId,
      sessionId: item.sessionId,
      status: item.status,
    })),
    decisions: task.decisions,
    writer: task.writer,
    allowedPaths: task.allowedPaths,
    baseline: task.baseline,
    revalidation: task.entry.revalidation,
    reworks: task.entry.reworks,
    operation: task.entry.operation,
  });
}

export function assertCurrentReworkReview(task: TaskSnapshot): 'independent' | 'main' {
  const implementerRun = getCurrentRunForRole(task, 'implementer');
  assertCondition(implementerRun, 'implementation_missing');
  const reviewerRun = getCurrentReviewerRun(task, implementerRun);
  if (reviewerRun) {
    assertCondition(
      reviewerRun.status === 'done' && reviewerRun.verdict === 'rework',
      'rework_requires_rework_verdict',
    );
    return 'independent';
  }
  const mainReview = task.entry.mainReview;
  assertCondition(
    mainReview &&
      mainReview.verdict === 'rework' &&
      isMainReviewCurrent(task, implementerRun, mainReview),
    'rework_requires_rework_verdict',
  );
  return 'main';
}

export function assertConcurrencyAllowed(task: TaskSnapshot, role: ChildRole): void {
  if (READONLY_PARALLEL_ROLES.has(role)) {
    return;
  }
  assertCondition(!task.writer, 'writer_still_active');
  const blockingRun = task.runs.some(
    (item) => item.status === 'running' && !READONLY_PARALLEL_ROLES.has(item.role),
  );
  assertCondition(!blockingRun, 'finish_existing_run_before_dispatch');
}

export function buildEffectiveAgentName(
  baseName: string,
  generation: number,
  parallelInstance: boolean,
): string {
  if (!parallelInstance) {
    return baseName;
  }
  const suffix = `-${generation}`;
  const prefix = baseName.slice(0, Math.max(1, 32 - suffix.length));
  return `${prefix}${suffix}`;
}
