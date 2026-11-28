import { spawn } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';

import { assertCondition, WorkflowError } from '#base/errors';
import { isNonEmptyText } from '#base/guards';

export type HerdrAgentSession = {
  agent?: string;
  kind?: string;
  source?: string;
  value?: string;
};

export type HerdrAgent = {
  name?: string;
  pane_id?: string;
  pane?: string;
  agent_status?: string;
  status?: string;
  agent_session?: HerdrAgentSession;
};

export type BoundedCommandOptions = {
  cwd?: string;
  timeout?: number;
  grace?: number;
  maxBytes?: number;
};

export type BoundedCommandResult = {
  status: number | null;
  stdout: string;
  stderr: string;
};

export function runBoundedCommand(
  executable: string,
  args: readonly string[],
  { cwd, timeout = 35000, grace = 1000, maxBytes = 1024 * 1024 }: BoundedCommandOptions = {},
): Promise<BoundedCommandResult> {
  return new Promise<BoundedCommandResult>((done, reject) => {
    const child = spawn(executable, [...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let deadline: NodeJS.Timeout | undefined;
    let hard: NodeJS.Timeout | undefined;
    let reason: { code: string; message: string } | undefined;

    function finish(error: Error | null, code?: number | null) {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(deadline);
      clearTimeout(hard);
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      if (error) {
        reject(error);
      } else {
        done({ status: code ?? null, stdout, stderr });
      }
    }

    function stop(targetReason: { code: string; message: string }) {
      if (reason) {
        return;
      }
      reason = targetReason;
      child.kill('SIGTERM');
      hard = setTimeout(() => {
        child.kill('SIGKILL');
        finish(new WorkflowError(targetReason.code, targetReason.message));
      }, grace);
    }

    function append(target: 'stdout' | 'stderr', chunk: Buffer | string) {
      if (reason || settled) {
        return;
      }
      const value = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (target === 'stdout') {
        stdout += value;
      } else {
        stderr += value;
      }
      if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > maxBytes) {
        stop({ code: 'workflow_cli_output_limit', message: '命令输出超过上限' });
      }
    }

    child.stdout.on('data', (chunk: Buffer) => append('stdout', chunk));
    child.stderr.on('data', (chunk: Buffer) => append('stderr', chunk));
    child.on('error', () =>
      finish(new WorkflowError('workflow_cli_spawn_failed', '无法启动命令进程')),
    );
    child.on('close', (code) =>
      finish(reason ? new WorkflowError(reason.code, reason.message) : null, code),
    );
    deadline = setTimeout(
      () => stop({ code: 'workflow_cli_timeout', message: '命令执行超时' }),
      timeout,
    );
  });
}

export function getHerdrSessionPath(agent: HerdrAgent | undefined): string | null {
  const reference = agent?.agent_session;
  if (
    !reference ||
    reference.agent !== 'pi' ||
    reference.kind !== 'path' ||
    !isNonEmptyText(reference.source, 300) ||
    !isNonEmptyText(reference.value, 4000) ||
    !isAbsolute(reference.value)
  ) {
    return null;
  }
  return resolve(reference.value);
}

export function getHerdrPaneId(agent: HerdrAgent | undefined): string | undefined {
  return agent?.pane_id ?? agent?.pane;
}

export function getHerdrAgentStatus(agent: HerdrAgent | undefined): string {
  return agent?.agent_status ?? agent?.status ?? '';
}

export function findVerifiedLiveAgent(
  agents: readonly HerdrAgent[],
  expected: { name?: string; pane?: string; sessionFile?: string | null },
): HerdrAgent | undefined {
  if (!expected.name || !expected.pane || !expected.sessionFile) {
    return undefined;
  }
  const expectedSession = resolve(expected.sessionFile);
  return agents.find(
    (item) =>
      item.name === expected.name &&
      getHerdrPaneId(item) === expected.pane &&
      getHerdrSessionPath(item) === expectedSession,
  );
}

export type HerdrCliResponse = Record<string, unknown> & {
  result?: {
    agents?: HerdrAgent[];
    root_pane?: { pane_id?: string };
  };
  agents?: HerdrAgent[];
};

export type HerdrClientOptions = {
  command?: typeof runBoundedCommand;
  managed?: boolean;
  repo: () => string;
};

export class HerdrClient {
  command: typeof runBoundedCommand;
  managed: boolean;
  repo: () => string;

  constructor({ command = runBoundedCommand, managed = false, repo }: HerdrClientOptions) {
    this.command = command;
    this.managed = managed;
    this.repo = repo;
  }

  async runCli(args: readonly string[]): Promise<HerdrCliResponse> {
    assertCondition(this.managed, 'workflow_requires_herdr_managed_pane');
    const result = await this.command('herdr', args, { cwd: this.repo() });
    assertCondition(result.status === 0, `herdr_${args.slice(0, 2).join('_')}_failed_or_uncertain`);
    try {
      return result.stdout.trim() ? (JSON.parse(result.stdout) as HerdrCliResponse) : {};
    } catch {
      throw new WorkflowError('herdr_response_invalid', 'herdr 返回了无效的 JSON 输出');
    }
  }

  async listAgents(): Promise<HerdrAgent[]> {
    const result = await this.runCli(['agent', 'list']);
    const agents = result.result?.agents ?? result.agents;
    assertCondition(Array.isArray(agents), 'herdr_agent_list_invalid');
    return agents;
  }
}
