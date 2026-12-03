import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';

import {
  buildTaskPanel,
  computePanelSignal,
  getCurrentRunForRole,
  loadTask,
  type ChildRole,
  type DispatchContextOptions,
  type ProjectProfile,
  type RequestObserver,
  type Role,
  type RunRecord,
  type RuntimeConfig,
  type RuntimeMetric,
  type TaskPanelView,
} from '@agent-workbench/workflow';

export type PiUiTheme = {
  fg: (color: string, text: string) => string;
  bold: (text: string) => string;
};

export type PiUiContext = {
  notify: (message: string, level?: 'info' | 'warning' | 'error') => void;
  confirm: (title: string, message: string) => Promise<boolean>;
  select: (title: string, options: string[]) => Promise<string | undefined>;
  input: (title: string, placeholder?: string) => Promise<string | undefined>;
  editor: (title: string, initialText: string) => Promise<string | undefined>;
  setWidget?: (
    key: string,
    value:
      | string[]
      | ((
          tui: unknown,
          theme: PiUiTheme,
        ) => { invalidate: () => void; render: (width: number) => string[] })
      | undefined,
  ) => void;
  setStatus?: (key: string, value: string | undefined) => void;
};

export type PiSessionEntry = {
  type?: string;
  customType?: string;
  data?: Record<string, unknown>;
  message?: {
    role?: string;
    customType?: string;
    details?: Record<string, unknown>;
    content?: unknown;
  };
};

export type PiSessionManager = {
  getSessionId: () => string;
  getSessionFile: () => string | undefined;
  getBranch?: () => PiSessionEntry[];
  getEntries?: () => PiSessionEntry[];
  appendCustomEntry: (customType: string, data: Record<string, unknown>) => void;
};

export type PiAvailableModel = {
  provider: string;
  id: string;
};

export type PiContext = {
  cwd: string;
  hasUI?: boolean;
  isIdle: () => boolean;
  hasPendingMessages?: () => boolean;
  waitForIdle?: () => Promise<void>;
  isProjectTrusted?: () => boolean;
  model?: { provider?: string; id?: string } | null;
  getContextUsage?: () =>
    | { tokens?: number | null; contextWindow?: number; percent?: number | null }
    | undefined;
  modelRegistry?: { getAvailable: () => PiAvailableModel[] };
  sessionManager: PiSessionManager;
  ui: PiUiContext;
  compact?: (options: {
    customInstructions: string;
    onComplete: () => void;
    onError: (error: Error) => void;
  }) => void;
  newSession?: (options: {
    setup?: (manager: PiSessionManager) => Promise<void> | void;
    withSession?: (fresh: {
      sessionManager: PiSessionManager;
      sendUserMessage: (text: string) => Promise<void> | void;
    }) => Promise<void> | void;
  }) => Promise<{ cancelled?: boolean } | undefined>;
};

export type ActiveModelRunBinding = {
  runId: string;
  role: ChildRole;
  sessionId: string;
  sessionFile: string;
};

export type ActiveCheckEntry = {
  controller: AbortController;
  promise: Promise<unknown>;
};

export type ExtensionOperations = {
  sealMainSession: () => void;
  leaveTask: (context: PiContext, options?: { preservePromptPrefix?: boolean }) => void;
  syncNow: (context: PiContext) => Promise<unknown>;
  startSync: (context: PiContext) => Promise<void>;
  stopSync: () => void;
  requestSync: (context: PiContext | undefined, reason?: string) => void;
  createDispatchContext: (context: PiContext) => DispatchContextOptions;
  attachTask: (value: RuntimeConfig, context: PiContext, persist?: boolean) => Promise<void>;
  runDiagnose: (context: PiContext) => Promise<void>;
  openMenu: (context: PiContext) => Promise<string | undefined>;
  ensureProfile: (context: PiContext, edit?: boolean) => Promise<ProjectProfile>;
};

export type RegisteredWorkflowTool<TInput extends object = Record<string, unknown>> = {
  name: string;
  label: string;
  description: string;
  parameters: object;
  workflowRoles: readonly Role[];
  execute: (
    toolCallId: string,
    input: TInput,
    signal: AbortSignal | undefined,
    update: unknown,
    context: PiContext | undefined,
  ) => Promise<unknown>;
};

export type ExtensionRuntime = {
  pi: ExtensionAPI;
  extensionPath: string;
  registeredTools: Set<string>;
  toolRoles: Map<string, readonly Role[]>;
  operations: ExtensionOperations;
  config: RuntimeConfig | undefined;
  observer: RequestObserver | undefined;
  timer: NodeJS.Timeout | undefined;
  lastContext: PiContext | undefined;
  reason: string;
  phase: string;
  warnedContextBudget: boolean;
  warnedContextTiers: Set<'80' | '100'>;
  preDispatchToolCalls: number;
  warnedExplorationTiers: Set<20 | 40>;
  polling: boolean;
  attachmentError: string | null;
  queuedNotificationIds: Set<string>;
  activeChecks: Map<string, ActiveCheckEntry>;
  pendingModelRun: ActiveModelRunBinding | null;
  rulesDigest: string | null;
  frozenRulesSection: string | null;
  sentFullContext: boolean;
  activating: boolean;
  bindingInactive: boolean;
  syncActive: boolean;
  lastSyncError: string | undefined;
  nextSyncDelayMs: number | undefined;
  metrics: RuntimeMetric[];
  turnIndex: number;
  stopToolsAfterDispatch: number | null;
  normalToolSnapshot: string[] | null;
  lastPanelKey: string | undefined;
  panelCache: {
    at: number;
    builtAt: number;
    taskDir: string;
    context: PiContext;
    panel: TaskPanelView;
    signal: string;
  } | null;
  registerTool: <TInput extends object>(tool: RegisteredWorkflowTool<TInput>) => void;
  selectToolsForRole: (role: Role | null) => string[];
  getConfiguredSpec: () => string | undefined;
  clearUI: (context: PiContext | undefined) => void;
  refreshUI: (context: PiContext | undefined) => void;
  getSessionId: (context: PiContext) => string;
  getCurrentRun: () => RunRecord | null;
  getModelBinding: (
    context: PiContext | undefined,
    includeTerminal?: boolean,
  ) => ActiveModelRunBinding | null;
  getObserverMetadata: () => Record<string, unknown>;
};

const PANEL_REFRESH_TTL_MS = 1000;
const PANEL_SIGNATURE_MAX_AGE_MS = 60_000;

function createPanelWidget(panel: TaskPanelView) {
  return (_tui: unknown, theme: PiUiTheme) => ({
    invalidate() {},
    render(width: number) {
      return panel.lines.map((line, index) => {
        const fitted = truncateToWidth(line, width);
        if (index === 0) {
          return theme.fg(panel.state === '待用户' ? 'warning' : 'accent', theme.bold(fitted));
        }
        if (line.startsWith('下一步')) {
          return theme.fg('muted', fitted);
        }
        return fitted;
      });
    },
  });
}

const SYNC_TRIGGERING_TOOLS = new Set([
  'workflow_dispatch',
  'workflow_rework',
  'workflow_resume',
  'workflow_nudge',
  'workflow_finalize',
  'workflow_stop',
  'workflow_finish',
  'workflow_scope',
  'workflow_decision',
  'workflow_main_review',
  'workflow_check',
]);

function measureDisplayWidth(text: string): number {
  let cells = 0;
  for (const ch of text) {
    cells +=
      /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/u.test(
        ch,
      )
        ? 2
        : 1;
  }
  return cells;
}

function truncateToWidth(text: string, width: number): string {
  if (width <= 8 || measureDisplayWidth(text) <= width) {
    return text;
  }
  let cells = 0;
  let output = '';
  for (const ch of text) {
    const size = measureDisplayWidth(ch);
    if (cells + size >= width) {
      break;
    }
    cells += size;
    output += ch;
  }
  return `${output}…`;
}

export function createExtensionRuntime(pi: ExtensionAPI, extensionPath: string): ExtensionRuntime {
  const runtime: ExtensionRuntime = {
    pi,
    extensionPath,
    registeredTools: new Set(),
    toolRoles: new Map(),
    operations: {} as ExtensionOperations,
    config: undefined,
    observer: undefined,
    timer: undefined,
    lastContext: undefined,
    reason: 'unknown',
    phase: 'unknown',
    warnedContextBudget: false,
    warnedContextTiers: new Set(),
    preDispatchToolCalls: 0,
    warnedExplorationTiers: new Set(),
    polling: false,
    attachmentError: null,
    queuedNotificationIds: new Set(),
    activeChecks: new Map(),
    pendingModelRun: null,
    rulesDigest: null,
    frozenRulesSection: null,
    sentFullContext: false,
    activating: false,
    bindingInactive: false,
    syncActive: true,
    lastSyncError: undefined,
    nextSyncDelayMs: undefined,
    metrics: [],
    turnIndex: 0,
    stopToolsAfterDispatch: null,
    normalToolSnapshot: null,
    lastPanelKey: undefined,
    panelCache: null,

    registerTool<TInput extends object>(tool: RegisteredWorkflowTool<TInput>) {
      runtime.registeredTools.add(tool.name);
      runtime.toolRoles.set(tool.name, tool.workflowRoles);
      const definition: ToolDefinition = {
        name: tool.name,
        label: tool.label,
        description: tool.description,
        parameters: tool.parameters as ToolDefinition['parameters'],
        defaultActive: false,
        execute: async (id, input, signal, update, rawContext) => {
          const context = rawContext as unknown as PiContext | undefined;
          try {
            const result = await tool.execute(id, input as TInput, signal, update, context);
            if (SYNC_TRIGGERING_TOOLS.has(tool.name)) {
              runtime.operations.requestSync(context, `tool:${tool.name}`);
            }
            return result as Awaited<ReturnType<ToolDefinition['execute']>>;
          } finally {
            runtime.refreshUI(context);
          }
        },
      };
      pi.registerTool(definition);
    },

    selectToolsForRole(role) {
      if (!pi.getActiveTools || !pi.setActiveTools) {
        return [];
      }
      const active = pi.getActiveTools();
      const currentNormal = active.filter((name) => !runtime.registeredTools.has(name));
      runtime.normalToolSnapshot ??= currentNormal;
      if (!role) {
        const restore = active.filter((name) => !runtime.registeredTools.has(name));
        if (active.length !== restore.length) {
          pi.setActiveTools(restore);
        }
        return [];
      }

      const roleWorkflowTools = [...runtime.toolRoles.entries()]
        .filter(([, roles]) => roles.includes(role))
        .map(([name]) => name);

      const allNormal = [...new Set([...runtime.normalToolSnapshot, ...currentNormal])];
      const expected = [...new Set([...allNormal, ...roleWorkflowTools])];
      if (active.length !== expected.length || active.some((name) => !expected.includes(name))) {
        pi.setActiveTools(expected);
      }
      return roleWorkflowTools;
    },

    getConfiguredSpec() {
      const flagValue = pi.getFlag?.('workflow-config');
      if (typeof flagValue === 'string' && flagValue.trim()) {
        return flagValue;
      }
      return process.env.WORKFLOW_RUNTIME_CONFIG;
    },

    clearUI(context) {
      runtime.lastPanelKey = undefined;
      runtime.panelCache = null;
      context?.ui.setWidget?.('agent-workbench', undefined);
      context?.ui.setStatus?.('agent-workbench', undefined);
    },

    refreshUI(context) {
      if (!context) {
        return;
      }
      if (!runtime.config) {
        runtime.clearUI(context);
        return;
      }
      const started = performance.now();
      let errorText: string | undefined;
      let cached = false;
      try {
        const taskDir = runtime.config.taskDir;
        const cache = runtime.panelCache;
        if (cache && cache.taskDir === taskDir && started - cache.at < PANEL_REFRESH_TTL_MS) {
          cached = true;
          if (cache.context !== context) {
            cache.context = context;
            context.ui.setWidget?.('agent-workbench', createPanelWidget(cache.panel));
          }
          return;
        }
        const task = loadTask(taskDir);
        const signal = computePanelSignal(task);
        if (
          cache &&
          cache.taskDir === taskDir &&
          cache.signal === signal &&
          started - cache.builtAt < PANEL_SIGNATURE_MAX_AGE_MS
        ) {
          cache.at = started;
          cached = true;
          if (cache.context !== context) {
            cache.context = context;
            context.ui.setWidget?.('agent-workbench', createPanelWidget(cache.panel));
          }
          return;
        }
        const panel = buildTaskPanel(task);
        runtime.panelCache = { at: started, builtAt: started, taskDir, context, panel, signal };
        const key = panel.lines.join('\n');
        if (key === runtime.lastPanelKey) {
          return;
        }
        runtime.lastPanelKey = key;
        context.ui.setWidget?.('agent-workbench', createPanelWidget(panel));
      } catch (error) {
        errorText = error instanceof Error ? error.message : String(error);
        context.ui.setWidget?.('agent-workbench', [
          '工作流状态读取失败，请运行 /workflow:doctor 排查，不要按正常完成继续。',
        ]);
      } finally {
        runtime.metrics.push({
          at: new Date().toISOString(),
          kind: 'refreshUI',
          durationMs: performance.now() - started,
          ...(cached ? { cached: true } : {}),
          ...(errorText ? { error: errorText } : {}),
        });
        if (runtime.metrics.length > 50) {
          runtime.metrics.splice(0, runtime.metrics.length - 50);
        }
      }
    },

    getSessionId(context) {
      return context.sessionManager.getSessionId();
    },

    getCurrentRun() {
      if (!runtime.config || runtime.config.role === 'main') {
        return null;
      }
      try {
        const task = loadTask(runtime.config.taskDir);
        return getCurrentRunForRole(task, runtime.config.role) ?? null;
      } catch {
        return null;
      }
    },

    getModelBinding(context, includeTerminal = false) {
      if (!context || !runtime.config || runtime.config.role === 'main') {
        return null;
      }
      const run = runtime.getCurrentRun();
      const sessionFile = context.sessionManager.getSessionFile();
      if (
        !run ||
        !sessionFile ||
        (!includeTerminal && run.status !== 'running') ||
        resolve(run.sessionFile) !== resolve(sessionFile)
      ) {
        return null;
      }
      return {
        runId: run.runId,
        role: run.role,
        sessionId: runtime.getSessionId(context),
        sessionFile: resolve(run.sessionFile),
      };
    },

    getObserverMetadata() {
      let taskId: string | null = null;
      if (runtime.config) {
        try {
          taskId = loadTask(runtime.config.taskDir).id;
        } catch {
          taskId = null;
        }
      }
      return {
        taskId,
        role: runtime.config?.role ?? null,
        phase: runtime.phase,
        reason: runtime.reason,
        runId: runtime.getCurrentRun()?.runId ?? null,
        sessionFile: runtime.lastContext?.sessionManager.getSessionFile() ?? null,
        sessionId: runtime.lastContext ? runtime.getSessionId(runtime.lastContext) : null,
      };
    },
  };

  return runtime;
}
