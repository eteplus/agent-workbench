import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { getCurrentTimestamp } from '#base/clock';
import { hashBytes } from '#base/crypto';
import { assertCondition, formatErrorMessage, WorkflowError } from '#base/errors';
import type { CheckAttemptRecord, CheckFailureLine, CheckTermination } from '#base/types';
import { getActiveCheckAttempt } from '#domain/gates';
import { getTaskWorkingRoot } from '#domain/paths';
import { summarizeChecks } from '#domain/profile';
import { computeTreeHash, runGitSafe } from '#git/client';
import { loadTask, updateTaskInTransaction } from '#store/sqlite-store';

const DEFAULT_MAX_LOG_BYTES = 32 * 1024 * 1024;
const TAIL_BUFFER_BYTES = 64 * 1024;
const FAILURE_LINE_REGEX = /fail|error|assert|not ok|exception/i;

function quoteShellArg(arg: string): string {
  if (!arg) {
    return "''";
  }
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) {
    return arg;
  }
  return JSON.stringify(arg);
}

export type ProcessCheckResult = {
  processGroupId: number | null;
  status: number | null;
  termination: CheckTermination;
  cleanupVerified: boolean;
  cleanupError: string | null;
  stdout: string;
  stderr: string;
  failureLines?: CheckFailureLine[];
};

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export function isProcessGroupAlive(pgid: number): { alive: boolean; error: string | null } {
  if (!Number.isInteger(pgid) || pgid <= 1) {
    return { alive: false, error: null };
  }
  try {
    process.kill(-pgid, 0);
    return { alive: true, error: null };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') {
      return { alive: false, error: null };
    }
    return { alive: true, error: code ?? 'UNKNOWN' };
  }
}

function appendBoundedTail(current: string, addition: string, maxChars: number): string {
  const combined = current + addition;
  if (combined.length <= maxChars) {
    return combined;
  }
  return combined.slice(-maxChars);
}

export function executeProcessGroupCheck(
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    graceMs?: number;
    maxBytes?: number;
    logFd?: number;
    onSpawn?: (processGroupId: number) => void | Promise<void>;
  },
): Promise<ProcessCheckResult> {
  assertCondition(process.platform !== 'win32', 'check_process_groups_unsupported');
  const timeoutMs = options.timeoutMs ?? 120_000;
  const graceMs = options.graceMs ?? 1000;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_LOG_BYTES;
  assertCondition(
    Number.isInteger(timeoutMs) &&
      timeoutMs > 0 &&
      timeoutMs <= 2_147_483_647 &&
      Number.isInteger(graceMs) &&
      graceMs >= 0 &&
      graceMs <= 60_000,
    'invalid_check_deadline',
  );

  if (options.signal?.aborted) {
    return Promise.resolve({
      processGroupId: null,
      status: null,
      termination: 'cancelled',
      cleanupVerified: true,
      cleanupError: null,
      stdout: '',
      stderr: '',
      failureLines: [],
    });
  }

  return new Promise<ProcessCheckResult>((resolveResult) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdoutTail = '';
    let stderrTail = '';
    let bytes = 0;
    let logTruncated = false;
    let status: number | null = null;
    let termination: CheckTermination = null;
    let done = false;
    let deadline: NodeJS.Timeout | undefined;
    let hard: NodeJS.Timeout | undefined;
    let reap: NodeJS.Timeout | undefined;
    let stopAt = 0;
    let cleanupError: string | null = null;
    let ownershipRecord: Promise<void> | undefined;
    let partialLine = '';
    let lineNumber = 0;
    const failureLines: CheckFailureLine[] = [];

    function scanLines(text: string): void {
      const combined = partialLine + text;
      const parts = combined.split('\n');
      partialLine = parts.pop() ?? '';
      for (const line of parts) {
        lineNumber += 1;
        if (failureLines.length < 8 && FAILURE_LINE_REGEX.test(line)) {
          failureLines.push({ line: lineNumber, text: line.slice(0, 300) });
        }
      }
    }

    function isGroupRunning(): boolean {
      if (!child.pid) {
        return false;
      }
      if (cleanupError) {
        return true;
      }
      const probe = isProcessGroupAlive(child.pid);
      if (probe.error) {
        cleanupError = probe.error;
      }
      return probe.alive;
    }

    function signalGroup(sig: NodeJS.Signals): void {
      if (child.pid && !cleanupError) {
        try {
          process.kill(-child.pid, sig);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ESRCH') {
            cleanupError = code ?? 'UNKNOWN';
          }
        }
      }
    }

    function finish(): void {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(deadline);
      clearTimeout(hard);
      clearTimeout(reap);
      options.signal?.removeEventListener('abort', onAbort);
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();

      if (partialLine && failureLines.length < 8 && FAILURE_LINE_REGEX.test(partialLine)) {
        lineNumber += 1;
        failureLines.push({ line: lineNumber, text: partialLine.slice(0, 300) });
      }

      function buildResult(): ProcessCheckResult {
        return {
          processGroupId: child.pid ?? null,
          status,
          termination,
          cleanupVerified: !isGroupRunning(),
          cleanupError,
          stdout: stdoutTail,
          stderr: stderrTail,
          failureLines,
        };
      }

      if (ownershipRecord) {
        void ownershipRecord.then(() => resolveResult(buildResult()));
      } else {
        resolveResult(buildResult());
      }
    }

    function waitReaped(): void {
      if (cleanupError || !isGroupRunning() || Date.now() >= stopAt) {
        finish();
      } else {
        reap = setTimeout(waitReaped, 20);
      }
    }

    function stop(reason: Exclude<CheckTermination, null>): void {
      if (done || termination) {
        return;
      }
      termination = reason;
      clearTimeout(deadline);
      signalGroup('SIGTERM');
      hard = setTimeout(() => {
        signalGroup('SIGKILL');
        stopAt = Date.now() + 300;
        waitReaped();
      }, graceMs);
    }

    function onAbort(): void {
      stop('cancelled');
    }

    function collect(target: 'stdout' | 'stderr') {
      return (chunk: Buffer) => {
        if (done) {
          return;
        }
        bytes += chunk.length;
        if (options.logFd !== undefined && !logTruncated) {
          if (bytes > maxBytes) {
            logTruncated = true;
            try {
              writeSync(
                options.logFd,
                `\n[workflow] 日志超过 ${Math.round(maxBytes / (1024 * 1024))}MB，后续原始输出已截断，检查进程继续运行\n`,
              );
            } catch {
              // 日志写入失败不影响子进程运行，后续由 logDigest 校验。
            }
          } else {
            try {
              writeSync(options.logFd, chunk);
            } catch {
              // 日志写入失败不影响子进程生命周期回收，后续由 logDigest 校验。
            }
          }
        }
        const text = chunk.toString('utf8');
        scanLines(text);
        if (target === 'stdout') {
          stdoutTail = appendBoundedTail(stdoutTail, text, TAIL_BUFFER_BYTES);
        } else {
          stderrTail = appendBoundedTail(stderrTail, text, TAIL_BUFFER_BYTES);
        }
      };
    }

    child.stdout.on('data', collect('stdout'));
    child.stderr.on('data', collect('stderr'));
    child.on('error', () => {
      termination = 'spawn_error';
      finish();
    });
    child.on('exit', (code, exitSignal) => {
      status = code;
      if (!isGroupRunning()) {
        finish();
      } else if (!termination) {
        stop(exitSignal ? 'signal' : 'descendants_remaining');
      }
    });
    child.on('close', () => {
      if (!isGroupRunning()) {
        finish();
      }
    });

    options.signal?.addEventListener('abort', onAbort, { once: true });
    deadline = setTimeout(() => stop('timeout'), timeoutMs);

    const processGroupId = child.pid;
    if (processGroupId) {
      ownershipRecord = Promise.resolve()
        .then(() => options.onSpawn?.(processGroupId))
        .then(
          () => undefined,
          () => {
            if (done) {
              termination ??= 'ownership_record_failed';
            } else {
              stop('ownership_record_failed');
            }
          },
        );
    }
    if (options.signal?.aborted) {
      onAbort();
    }
  });
}

function openSafeLogDescriptor(logArg: string, repo: string): { logPath: string; fd: number } {
  const logStat = lstatSync(logArg, { throwIfNoEntry: false });
  assertCondition(
    !logStat?.isSymbolicLink() && (!existsSync(logArg) || Boolean(logStat?.isFile())),
    'unsafe_check_log_path: 日志路径必须是常规文件且不能为符号链接',
  );
  mkdirSync(dirname(logArg), { recursive: true, mode: 0o700 });
  const logPath = join(realpathSync(dirname(logArg)), basename(logArg));

  if (logPath.startsWith(`${repo}/`)) {
    const tracked = runGitSafe(repo, ['ls-files', '--', logPath]);
    assertCondition(tracked.status === 0, 'git_log_query_failed');
    assertCondition(!tracked.stdout.trim(), 'tracked_check_log_path');
  }

  try {
    const fd = openSync(
      logPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
      0o600,
    );
    return { logPath, fd };
  } catch (error) {
    const code =
      (error as NodeJS.ErrnoException).code === 'ELOOP'
        ? 'unsafe_check_log_path'
        : 'check_log_open_failed';
    throw new WorkflowError(code, formatErrorMessage(error));
  }
}

export function recoverCrashedChecks(taskDir: string): CheckAttemptRecord[] {
  const task = loadTask(taskDir);
  const active = getActiveCheckAttempt(task);
  if (!active) {
    return [];
  }
  const ownerAlive = isProcessAlive(active.ownerPid);
  const groupProbe = active.processGroupId
    ? isProcessGroupAlive(active.processGroupId)
    : { alive: false, error: null };

  // 只有在发起检查的主进程已死，且子进程组也确认不在运行时，才自动解锁。
  if (ownerAlive || groupProbe.alive) {
    return [];
  }

  const { result } = updateTaskInTransaction(task.taskDir, (draft) => {
    const target = draft.checkAttempts.find(
      (item) => item.attemptId === active.attemptId && item.isActive,
    );
    if (!target) {
      return [];
    }
    const now = getCurrentTimestamp();
    target.status = 'crashed';
    target.termination = target.termination ?? 'controller_crashed';
    target.evidenceComplete = false;
    target.cleanupVerified = true;
    target.isActive = false;
    target.finishedAt ??= now;
    target.resolvedAt = now;
    draft.history.push({
      kind: 'check_auto_recovered',
      payload: {
        attemptId: target.attemptId,
        checkName: target.checkName,
        ownerPid: target.ownerPid,
        processGroupId: target.processGroupId,
      },
      createdAt: now,
    });
    return [target];
  });
  return result;
}

export function resolveActiveCheck(taskDir: string, attemptId?: string): CheckAttemptRecord {
  recoverCrashedChecks(taskDir);
  const task = loadTask(taskDir);
  const target = attemptId
    ? task.checkAttempts.find((item) => item.attemptId === attemptId)
    : getActiveCheckAttempt(task);
  assertCondition(target, 'check_attempt_not_found');
  if (!target.isActive) {
    return target;
  }
  const ownerAlive = isProcessAlive(target.ownerPid);
  const groupProbe = target.processGroupId
    ? isProcessGroupAlive(target.processGroupId)
    : { alive: false, error: null };
  assertCondition(!ownerAlive || target.finishedAt !== null, 'check_still_running');
  assertCondition(!groupProbe.error, `check_process_group_unverified:${groupProbe.error}`);
  assertCondition(!groupProbe.alive, 'check_process_group_still_present');

  const { result } = updateTaskInTransaction(task.taskDir, (draft) => {
    const item = draft.checkAttempts.find((entry) => entry.attemptId === target.attemptId);
    assertCondition(item, 'check_attempt_not_found');
    const now = getCurrentTimestamp();
    item.cleanupVerified = true;
    item.cleanupError = null;
    item.isActive = false;
    item.resolvedAt = now;
    if (!item.finishedAt) {
      item.status = 'crashed';
      item.termination = 'controller_crashed';
      item.evidenceComplete = false;
      item.finishedAt = now;
    }
    draft.history.push({
      kind: 'check_resolved',
      payload: { attemptId: item.attemptId, checkName: item.checkName },
      createdAt: now,
    });
    return item;
  });
  return result;
}

export type RunTaskCheckResult =
  | { status: 'skipped'; message: string }
  | {
      status: 'passed' | 'failed';
      attempt: CheckAttemptRecord;
    };

export async function runTaskCheck(
  taskDir: string,
  checkName?: string,
  signal?: AbortSignal,
): Promise<RunTaskCheckResult> {
  recoverCrashedChecks(taskDir);
  const task = loadTask(taskDir);
  const summary = summarizeChecks(task);
  if (summary.status === 'skipped') {
    return { status: 'skipped', message: summary.message };
  }
  assertCondition(Boolean(checkName), 'check_name_required');
  const checkConfig = task.checks[checkName!];
  assertCondition(Boolean(checkConfig), `unknown_check:${checkName}`);
  assertCondition(!getActiveCheckAttempt(task), 'check_active_or_uncertain');

  const workingRoot = getTaskWorkingRoot(task);
  const attemptId = randomUUID();
  const checksDir = resolve(task.taskDir, 'evidence/checks');
  mkdirSync(checksDir, { recursive: true, mode: 0o700 });
  const rawLogPath = resolve(checksDir, `${checkName}-${attemptId}.log`);
  const { logPath, fd } = openSafeLogDescriptor(rawLogPath, workingRoot);
  const beforeTree = computeTreeHash(workingRoot, task.base);
  const startedAt = getCurrentTimestamp();

  const initialRecord: CheckAttemptRecord = {
    attemptId,
    checkName: checkName!,
    ownerPid: process.pid,
    ownerStartedAt: startedAt,
    processGroupId: null,
    status: 'running',
    exitCode: null,
    tree: beforeTree,
    afterTree: null,
    logPath,
    logDigest: null,
    termination: null,
    evidenceComplete: false,
    cleanupVerified: false,
    cleanupError: null,
    failureLines: [],
    isActive: true,
    startedAt,
    finishedAt: null,
    resolvedAt: null,
  };

  let execResult: ProcessCheckResult;
  try {
    updateTaskInTransaction(task.taskDir, (draft) => {
      assertCondition(!getActiveCheckAttempt(draft), 'check_active_or_uncertain');
      draft.checkAttempts.push(initialRecord);
    });

    writeSync(
      fd,
      [
        `check_started_at=${startedAt}`,
        `check_cwd=${workingRoot}`,
        `check_base=${task.base}`,
        `check_worktree=${beforeTree}`,
        `check_command=${checkConfig.argv.map(quoteShellArg).join(' ')}`,
        '',
      ].join('\n'),
    );

    const [command, ...commandArguments] = checkConfig.argv;
    execResult = await executeProcessGroupCheck(command, commandArguments, {
      cwd: workingRoot,
      signal,
      timeoutMs: checkConfig.timeoutMs,
      graceMs: checkConfig.graceMs,
      maxBytes: DEFAULT_MAX_LOG_BYTES,
      logFd: fd,
      onSpawn: (processGroupId) => {
        updateTaskInTransaction(task.taskDir, (draft) => {
          const entry = draft.checkAttempts.find((item) => item.attemptId === attemptId);
          if (entry) {
            entry.processGroupId = processGroupId;
          }
        });
      },
    });
  } finally {
    try {
      closeSync(fd);
    } catch {
      // 忽略已关闭描述符。
    }
  }

  const afterTree = computeTreeHash(workingRoot, task.base);
  const finishedAt = getCurrentTimestamp();
  const evidenceComplete =
    execResult.termination === null &&
    execResult.cleanupVerified &&
    existsSync(logPath) &&
    beforeTree === afterTree;
  const passed = evidenceComplete && execResult.status === 0;

  // 重新安全打开以附加结束摘要并计算最终日志摘要。
  if (existsSync(logPath)) {
    const appendFd = openSync(
      logPath,
      constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW,
    );
    try {
      writeSync(
        appendFd,
        [
          '',
          `check_finished_at=${finishedAt}`,
          `check_worktree_after=${afterTree}`,
          `check_evidence=${beforeTree === afterTree ? 'valid' : 'invalid'}`,
          `check_exit=${execResult.status ?? 'null'}`,
          '',
        ].join('\n'),
      );
    } finally {
      closeSync(appendFd);
    }
  }

  const logBytes = existsSync(logPath) ? readFileSync(logPath) : null;
  const logDigest = logBytes ? hashBytes(logBytes) : null;

  const { result: finalAttempt } = updateTaskInTransaction(task.taskDir, (draft) => {
    const entry = draft.checkAttempts.find((item) => item.attemptId === attemptId);
    assertCondition(entry, 'check_attempt_missing');
    entry.processGroupId = execResult.processGroupId ?? entry.processGroupId;
    entry.exitCode = execResult.status;
    entry.afterTree = afterTree;
    entry.logDigest = logDigest;
    entry.termination = execResult.termination;
    entry.evidenceComplete = evidenceComplete;
    entry.cleanupVerified = execResult.cleanupVerified;
    entry.cleanupError = execResult.cleanupError;
    entry.failureLines = execResult.failureLines ?? [];
    entry.status = passed ? 'passed' : 'failed';
    entry.finishedAt = finishedAt;
    // 子进程清理未确认时保持 isActive=true，阻止继续流转，直到核查进程组后解锁。
    entry.isActive = !execResult.cleanupVerified;
    draft.history.push({
      kind: 'check_finished',
      payload: {
        attemptId,
        checkName: checkName!,
        status: entry.status,
        exitCode: entry.exitCode,
        cleanupVerified: entry.cleanupVerified,
      },
      createdAt: finishedAt,
    });
    return entry;
  });

  return {
    status: passed ? 'passed' : 'failed',
    attempt: finalAttempt,
  };
}
