import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import {
  attachSessionToTask,
  createTask,
  formatDispatchMarker,
  getCurrentRunForRole,
  loadTask,
  recordAssistantObservation,
  type ChildRole,
  type DispatchContextOptions,
  type HerdrAgent,
  type ProjectProfile,
  type TaskSnapshot,
} from '../packages/workflow/src/index.ts';

export type TempRepoFixture = {
  root: string;
  repo: string;
  sessionsDir: string;
  cleanup: () => void;
};

export function createTempRepo(initialFiles: Record<string, string> = {}): TempRepoFixture {
  const root = mkdtempSync(join(tmpdir(), 'awb-test-'));
  const repo = resolve(root, 'repo');
  const sessionsDir = resolve(root, 'sessions');
  mkdirSync(repo, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });

  function git(...args: string[]) {
    execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
  }

  git('init');
  git('config', 'user.email', 'dev@example.com');
  git('config', 'user.name', 'Test Dev');
  writeFileSync(resolve(repo, '.gitignore'), '.agents/\n');
  writeFileSync(resolve(repo, 'src.ts'), 'export const value = 1;\n');
  for (const [relativePath, content] of Object.entries(initialFiles)) {
    const absolute = resolve(repo, relativePath);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  }
  git('add', '.');
  git('commit', '-m', 'init');

  return {
    root,
    repo,
    sessionsDir,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export function createTestProfile(overrides: Partial<ProjectProfile> = {}): ProjectProfile {
  return {
    flowTemplate: 'code-review',
    allowedPaths: [],
    checks: {},
    constraints: ['本地测试约束'],
    artifactRetention: 'compact',
    agents: {
      implementer: {
        provider: 'anthropic',
        model: 'claude-sonnet',
        thinking: 'medium',
        family: 'claude',
      },
      reviewer: {
        provider: 'openai',
        model: 'gpt-5',
        thinking: 'high',
        family: 'openai',
      },
    },
    policy: {
      requireCrossFamilyReview: false,
      maxReworks: 2,
    },
    ...overrides,
  };
}

export function createSessionFile(sessionsDir: string, name: string): string {
  const file = resolve(sessionsDir, `${name}.jsonl`);
  writeFileSync(
    file,
    `${JSON.stringify({ type: 'session', id: name, timestamp: new Date().toISOString() })}\n`,
  );
  return file;
}

export function appendSessionMessage(
  sessionFile: string,
  role: 'user' | 'assistant',
  content: string,
  extra: Record<string, unknown> = {},
): void {
  appendFileSync(
    sessionFile,
    `${JSON.stringify({
      type: 'message',
      id: `msg-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: new Date().toISOString(),
      message: { role, content, ...extra },
    })}\n`,
  );
}

export type FakeHerdrState = {
  agents: HerdrAgent[];
  closedPanes: string[];
  prompts: { agent: string; text: string }[];
  failOn?: string;
  paneCounter: number;
};

export function createFakeHerdr(
  taskDir: string,
  sessionsDir: string,
  options: {
    failOn?: string;
    autoWriteReceipt?: boolean;
    autoReplyAssistant?: boolean;
  } = {},
): {
  state: FakeHerdrState;
  command: NonNullable<DispatchContextOptions['command']>;
} {
  const state: FakeHerdrState = {
    agents: [],
    closedPanes: [],
    prompts: [],
    failOn: options.failOn,
    paneCounter: 0,
  };

  async function command(_executable: string, args: readonly string[]) {
    const key = args.slice(0, 2).join(' ');
    if (state.failOn === key) {
      return { status: 1, stdout: '', stderr: `forced failure on ${key}` };
    }
    if (key === 'agent list') {
      return {
        status: 0,
        stdout: JSON.stringify({ result: { agents: state.agents } }),
        stderr: '',
      };
    }
    if (key === 'tab create') {
      state.paneCounter += 1;
      const paneId = `pane-${state.paneCounter}`;
      return {
        status: 0,
        stdout: JSON.stringify({ result: { root_pane: { pane_id: paneId } } }),
        stderr: '',
      };
    }
    if (key === 'agent start') {
      const agentName = args[2];
      const paneIndex = args.indexOf('--pane');
      const paneId = paneIndex >= 0 ? args[paneIndex + 1] : 'pane-1';
      const configIndex = args.indexOf('--workflow-config');
      const configRaw = configIndex >= 0 ? args[configIndex + 1] : '{}';
      const config = JSON.parse(configRaw) as { role: ChildRole };
      const sessionId = `sess-${config.role}-${state.paneCounter}`;
      const sessionFile = createSessionFile(sessionsDir, sessionId);
      attachSessionToTask({
        taskDir,
        role: config.role,
        sessionId,
        sessionFile,
      });
      state.agents.push({
        name: agentName,
        pane_id: paneId,
        agent_status: 'idle',
        agent_session: {
          agent: 'pi',
          kind: 'path',
          source: 'fake-herdr',
          value: sessionFile,
        },
      });
      return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    }
    if (key === 'agent prompt') {
      const agentName = args[2];
      const promptText = args[3] ?? '';
      state.prompts.push({ agent: agentName, text: promptText });
      const agent = state.agents.find((item) => item.name === agentName);
      const sessionFile = agent?.agent_session?.value;
      if (sessionFile && existsSync(sessionFile) && options.autoWriteReceipt !== false) {
        appendSessionMessage(sessionFile, 'user', promptText);
        if (options.autoReplyAssistant !== false) {
          appendSessionMessage(sessionFile, 'assistant', '收到并开始处理', {
            model: 'claude-sonnet',
            responseModel: 'claude-sonnet-4-5',
            usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 50, cost: { total: 0.01 } },
          });
        }
      }
      if (state.failOn === 'agent prompt after receipt') {
        return { status: 1, stdout: '', stderr: 'timeout after delivery' };
      }
      return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    }
    if (key === 'pane close') {
      const paneId = args[2];
      state.closedPanes.push(paneId);
      state.agents = state.agents.filter((item) => item.pane_id !== paneId);
      return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    }
    return { status: 0, stdout: '{}', stderr: '' };
  }

  return { state, command };
}

export function bootstrapTask(
  fixture: TempRepoFixture,
  options: {
    goal?: string;
    profile?: Partial<ProjectProfile>;
    mainSessionId?: string;
  } = {},
): {
  task: TaskSnapshot;
  mainSessionId: string;
  mainSessionFile: string;
} {
  const mainSessionId = options.mainSessionId ?? 'main-sess-1';
  const mainSessionFile = createSessionFile(fixture.sessionsDir, mainSessionId);
  const task = createTask({
    repo: fixture.repo,
    goal: options.goal ?? '完成核心模块改造',
    profile: createTestProfile(options.profile),
    evidence: { quote: '确认范围' },
  });
  attachSessionToTask({
    taskDir: task.taskDir,
    role: 'main',
    sessionId: mainSessionId,
    sessionFile: mainSessionFile,
  });
  return {
    task: loadTask(task.taskDir),
    mainSessionId,
    mainSessionFile,
  };
}

export function writeRunReportAndObservation(params: {
  taskDir: string;
  role: ChildRole;
  verdict?: string;
  responseModel: string;
  family: string;
}): void {
  const task = loadTask(params.taskDir);
  const run = getCurrentRunForRole(task, params.role);
  if (!run) {
    throw new Error(`missing run for ${params.role}`);
  }
  const lines = [
    `# ${params.role} 报告`,
    `Run ID: ${run.runId}`,
    ...(params.verdict ? [`Review Verdict: ${params.verdict}`] : []),
    '已完成核对。',
  ];
  writeFileSync(run.reportPath, `${lines.join('\n')}\n`);
  recordAssistantObservation({
    taskDir: task.taskDir,
    sessionId: run.sessionId,
    role: params.role,
    runBinding: { runId: run.runId, role: params.role, sessionId: run.sessionId },
    message: {
      role: 'assistant',
      provider: task.agents[params.role]?.provider ?? 'anthropic',
      model: task.agents[params.role]?.model ?? 'claude-sonnet',
      responseModel: params.responseModel,
    },
    family: params.family,
  });
}

export function writeDispatchReceipt(
  sessionFile: string,
  operationId: string,
  runId: string,
): void {
  appendSessionMessage(sessionFile, 'user', `${formatDispatchMarker(operationId, runId)} 执行任务`);
  appendSessionMessage(sessionFile, 'assistant', '收到');
}
