import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { assertCondition } from '#base/errors';
import { isNonEmptyText } from '#base/guards';
import { isDispatchReceipt } from '#domain/gates';
import {
  findVerifiedLiveAgent,
  getHerdrAgentStatus,
  getHerdrPaneId,
  getHerdrSessionPath,
  HerdrClient,
  runBoundedCommand,
  type HerdrAgent,
} from '#herdr/adapter';
import type {
  AgentPresenceStatus,
  AgentRuntimeHandle,
  AgentRuntimePort,
  AllocateWorkspacePaneRequest,
  ClosePaneRequest,
  StartAgentSessionRequest,
} from '#ports/agent-runtime';
import { loadTask } from '#store/sqlite-store';

export function readPiTranscriptEntries(sessionFile: string, offsetBytes: number): unknown[] {
  if (!existsSync(sessionFile)) {
    return [];
  }
  const bytes = readFileSync(sessionFile);
  if (bytes.length <= offsetBytes) {
    return [];
  }
  const lines = bytes.subarray(offsetBytes).toString('utf8').split('\n').filter(Boolean);
  const parsed: unknown[] = [];
  for (const line of lines) {
    try {
      parsed.push(JSON.parse(line));
    } catch {
      // 忽略正在写入的残缺行。
    }
  }
  return parsed;
}

function mapHerdrAgentToHandle(agent: HerdrAgent): AgentRuntimeHandle {
  return {
    agentName: agent.name ?? '',
    paneId: getHerdrPaneId(agent),
    sessionFile: getHerdrSessionPath(agent),
  };
}

export type PiHerdrRuntimeOptions = {
  taskDirectory: string;
  repositoryRoot?: () => string;
  managed?: boolean;
  command?: typeof runBoundedCommand;
  delay?: (milliseconds: number) => Promise<unknown>;
  observeAttempts?: number;
  observeIntervalMilliseconds?: number;
};

export function createPiHerdrRuntime(options: PiHerdrRuntimeOptions): AgentRuntimePort {
  const herdr = new HerdrClient({
    command: options.command ?? runBoundedCommand,
    managed: options.managed ?? process.env.HERDR_ENV === '1',
    repo: options.repositoryRoot ?? (() => loadTask(options.taskDirectory).repo),
  });
  const delay =
    options.delay ??
    ((milliseconds: number) => new Promise((done) => setTimeout(done, milliseconds)));
  const intervalMilliseconds = options.observeIntervalMilliseconds ?? 100;

  return {
    async listLiveAgents(): Promise<AgentRuntimeHandle[]> {
      const agents = await herdr.listAgents();
      return agents.map(mapHerdrAgentToHandle);
    },

    async allocateWorkspacePane(request: AllocateWorkspacePaneRequest): Promise<string> {
      const created = await herdr.runCli([
        'tab',
        'create',
        '--cwd',
        request.repositoryRoot,
        '--label',
        `${request.taskId}-${request.role}`,
        '--no-focus',
      ]);
      const newPaneId = created.result?.root_pane?.pane_id;
      assertCondition(
        isNonEmptyText(newPaneId, 200) &&
          newPaneId !== request.mainPaneId &&
          !request.knownPaneIds?.has(newPaneId),
        'new_pane_not_verified',
      );
      return newPaneId;
    },

    async startAgentSession(request: StartAgentSessionRequest): Promise<AgentRuntimeHandle> {
      const childConfiguration = JSON.stringify({
        taskDir: request.taskDirectory,
        role: request.role,
        phase: request.role,
        notify: false,
        family: request.profile.family,
        expectedResponseModel: request.profile.expectedResponseModel ?? null,
      });

      await herdr.runCli([
        'agent',
        'start',
        request.agentName,
        '--kind',
        'pi',
        '--pane',
        request.paneId,
        '--',
        '--provider',
        request.profile.provider,
        '--model',
        request.profile.model,
        '--thinking',
        request.profile.thinking,
        '--extension',
        request.extensionPath,
        '--workflow-config',
        childConfiguration,
      ]);

      const maxAttempts =
        options.observeAttempts !== undefined
          ? options.observeAttempts
          : Math.max(1, Math.ceil((request.timeoutMilliseconds ?? 15_000) / intervalMilliseconds));

      let observedSessionId: string | undefined;
      let observedSessionFile: string | null = null;

      for (let attempt = 0; attempt < maxAttempts && !observedSessionFile; attempt++) {
        assertCondition(!request.isCancelled(), 'dispatch_cancelled_or_replaced');
        const latest = loadTask(request.taskDirectory);
        const matched = latest.sessions.find(
          (item) =>
            item.role === request.role &&
            !request.knownSessionIds.has(item.sessionId) &&
            Boolean(item.sessionFile),
        );
        if (matched && matched.sessionFile) {
          observedSessionId = matched.sessionId;
          observedSessionFile = matched.sessionFile;
          break;
        }
        await delay(intervalMilliseconds);
      }

      assertCondition(
        observedSessionId && observedSessionFile,
        'session_not_observed_no_prompt_sent',
      );

      const liveAgents = await herdr.listAgents();
      const liveOwner = findVerifiedLiveAgent(liveAgents, {
        name: request.agentName,
        pane: request.paneId,
        sessionFile: observedSessionFile,
      });
      assertCondition(liveOwner, 'observed_session_not_owned_by_started_agent');

      return {
        agentName: request.agentName,
        paneId: request.paneId,
        sessionId: observedSessionId,
        sessionFile: observedSessionFile,
      };
    },

    async sendPrompt(handle: AgentRuntimeHandle, promptText: string): Promise<void> {
      await herdr.runCli(['agent', 'prompt', handle.agentName, promptText]);
    },

    async inspectAgentStatus(handle: AgentRuntimeHandle): Promise<AgentPresenceStatus> {
      try {
        const agents = await herdr.listAgents();
        const live = findVerifiedLiveAgent(agents, {
          name: handle.agentName,
          pane: handle.paneId,
          sessionFile: handle.sessionFile,
        });
        if (!live) {
          return 'exited';
        }
        const status = getHerdrAgentStatus(live);
        if (status === 'idle' || status === 'done') {
          return 'idle';
        }
        if (status) {
          return 'busy';
        }
        return 'idle';
      } catch {
        return 'unknown';
      }
    },

    async hasPromptReceipt(
      handle: AgentRuntimeHandle,
      marker: string,
      offsetBytes: number,
    ): Promise<boolean> {
      if (!handle.sessionFile) {
        return false;
      }
      const entries = readPiTranscriptEntries(resolve(handle.sessionFile), offsetBytes);
      return entries.some((entry) => isDispatchReceipt(entry, marker));
    },

    async closePaneIfUnused(
      request: ClosePaneRequest,
    ): Promise<'closed' | 'unverified' | 'skipped'> {
      if (request.mainPaneId && request.paneId === request.mainPaneId) {
        return 'unverified';
      }
      try {
        const agents = await herdr.listAgents();
        const paneOwner = agents.find((item) => getHerdrPaneId(item) === request.paneId);
        if (request.allowEmptyOrphan) {
          if (!paneOwner || !getHerdrSessionPath(paneOwner)) {
            await herdr.runCli(['pane', 'close', request.paneId]);
            return 'closed';
          }
          return 'skipped';
        }
        const verified =
          request.expectedAgentName && request.expectedSessionFile
            ? findVerifiedLiveAgent(agents, {
                name: request.expectedAgentName,
                pane: request.paneId,
                sessionFile: request.expectedSessionFile,
              })
            : undefined;
        const isOrphan =
          !request.expectedSessionFile && (!paneOwner || !getHerdrSessionPath(paneOwner));
        if (!verified && !isOrphan) {
          return 'unverified';
        }
        await herdr.runCli(['pane', 'close', request.paneId]);
        return 'closed';
      } catch {
        return 'unverified';
      }
    },
  };
}
