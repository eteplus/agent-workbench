import { watch, type FSWatcher } from 'node:fs';
import { performance } from 'node:perf_hooks';

import {
  collectTaskNotifications,
  findVerifiedLiveAgent,
  formatErrorMessage,
  HerdrClient,
  loadTask,
  recordAgentNotice,
  type NotificationRecord,
} from '@agent-workbench/workflow';

import type { ExtensionRuntime, PiContext } from './extension-state.ts';

export function createNotificationSync(runtime: ExtensionRuntime) {
  let wakeTimer: NodeJS.Timeout | undefined;
  let pollTimer: NodeJS.Timeout | undefined;
  let watcher: FSWatcher | undefined;
  let pendingWake = false;
  let idlePolls = 0;
  let stopped = true;
  let activeSync: Promise<NotificationRecord[]> | null = null;

  function isEnabled(): boolean {
    return runtime.config?.role === 'main' && Boolean(runtime.config.notify);
  }

  function recordMetric(durationMs: number, error?: string): void {
    runtime.metrics.push({
      at: new Date().toISOString(),
      kind: 'sync',
      durationMs,
      ...(error ? { error } : {}),
    });
    if (runtime.metrics.length > 50) {
      runtime.metrics.splice(0, runtime.metrics.length - 50);
    }
  }

  async function runSyncOnce(context: PiContext): Promise<NotificationRecord[]> {
    if (!isEnabled() || runtime.polling || !runtime.config) {
      return [];
    }
    const started = performance.now();
    let errorText: string | undefined;
    runtime.polling = true;
    try {
      const task = loadTask(runtime.config.taskDir);
      const runningRuns = task.runs.filter((run) => run.status === 'running');
      if (runningRuns.length > 0) {
        try {
          const herdr = new HerdrClient({
            managed: process.env.HERDR_ENV === '1',
            repo: () => task.repo,
          });
          const liveAgents = await herdr.listAgents();
          for (const run of runningRuns) {
            const agent = task.agents[run.role];
            const pane = run.paneId ?? agent?.pane ?? task.entry.panes[run.role]?.pane;
            const live = findVerifiedLiveAgent(liveAgents, {
              name: run.agentName ?? agent?.name,
              pane,
              sessionFile: run.sessionFile,
            });
            if (!live) {
              recordAgentNotice(task.taskDir, run.runId, 'agent_presence_unknown');
            }
          }
        } catch {
          // Herdr 暂不可查时保持现状，不误判子代理已消失。
        }
      }

      const events = collectTaskNotifications(task.taskDir);
      runtime.syncActive = runningRuns.length > 0 || events.length > 0;
      runtime.lastSyncError = undefined;

      if (context.isIdle()) {
        for (const event of events) {
          if (runtime.queuedNotificationIds.has(event.id)) {
            continue;
          }
          runtime.queuedNotificationIds.add(event.id);
          try {
            runtime.pi.sendUserMessage(
              `[workflow-event:${event.id}] 子任务 ${event.runId} 当前状态为 ${event.status}。报告：${event.reportPath ?? '无'}。请先核对任务状态和当前代码，不要把完成当作用户批准。`,
              { deliverAs: 'followUp' },
            );
          } catch (error) {
            runtime.queuedNotificationIds.delete(event.id);
            throw error;
          }
        }
      }
      return events;
    } catch (error) {
      errorText = formatErrorMessage(error);
      throw error;
    } finally {
      runtime.polling = false;
      recordMetric(performance.now() - started, errorText);
      runtime.refreshUI(context);
    }
  }

  function invokeSync(context: PiContext): Promise<NotificationRecord[]> {
    const promise = runSyncOnce(context);
    if (runtime.polling) {
      activeSync = promise;
      void promise.finally(() => {
        if (activeSync === promise) {
          activeSync = null;
        }
      });
    }
    return promise;
  }

  async function syncNow(context: PiContext): Promise<NotificationRecord[]> {
    while (runtime.polling && activeSync) {
      try {
        await activeSync;
      } catch {
        // 前一次同步失败不阻塞手动重试。
      }
    }
    return invokeSync(context);
  }

  function nextPollDelay(): number {
    if (runtime.syncActive) {
      return 2000;
    }
    const schedule = [5000, 10_000, 30_000];
    return schedule[Math.min(Math.max(idlePolls - 1, 0), schedule.length - 1)];
  }

  function scheduleNext(context: PiContext, ms: number): void {
    if (!isEnabled() || stopped) {
      return;
    }
    clearTimeout(pollTimer);
    runtime.nextSyncDelayMs = ms;
    pollTimer = setTimeout(() => {
      void loop(context);
    }, ms);
    pollTimer.unref?.();
    runtime.timer = pollTimer;
  }

  async function loop(context: PiContext): Promise<void> {
    if (runtime.polling && activeSync) {
      pendingWake = true;
      try {
        await activeSync;
      } catch {
        // 忽略前次错误，由下一轮继续报告。
      }
    } else {
      try {
        await invokeSync(context);
      } catch (error) {
        const message = formatErrorMessage(error);
        if (runtime.lastSyncError !== message) {
          context.ui.notify(`工作流状态同步失败：${message}`, 'error');
        }
        runtime.lastSyncError = message;
      }
    }
    if (!isEnabled() || stopped) {
      return;
    }
    if (runtime.syncActive) {
      idlePolls = 0;
    } else {
      idlePolls += 1;
    }
    if (pendingWake) {
      pendingWake = false;
      scheduleNext(context, 0);
    } else {
      scheduleNext(context, nextPollDelay());
    }
  }

  function requestSync(context: PiContext | undefined): void {
    if (!context || !isEnabled() || stopped) {
      return;
    }
    runtime.syncActive = true;
    idlePolls = 0;
    if (runtime.polling) {
      pendingWake = true;
      return;
    }
    if (wakeTimer) {
      return;
    }
    wakeTimer = setTimeout(() => {
      wakeTimer = undefined;
      clearTimeout(pollTimer);
      void loop(context);
    }, 25);
    wakeTimer.unref?.();
  }

  function stopSync(): void {
    watcher?.close();
    watcher = undefined;
    clearTimeout(wakeTimer);
    clearTimeout(pollTimer);
    wakeTimer = undefined;
    pollTimer = undefined;
    runtime.timer = undefined;
    pendingWake = false;
    idlePolls = 0;
    stopped = true;
  }

  async function startSync(context: PiContext): Promise<void> {
    stopSync();
    stopped = false;
    if (!isEnabled() || !runtime.config) {
      return;
    }
    try {
      watcher = watch(runtime.config.taskDir, (_event, filename) => {
        if (filename === '.notify' || filename === 'task.json') {
          requestSync(context);
        }
      });
      watcher.on('error', () => {});
    } catch {
      watcher = undefined;
    }
    await loop(context);
  }

  return {
    syncNow,
    startSync,
    stopSync,
    requestSync,
  };
}
