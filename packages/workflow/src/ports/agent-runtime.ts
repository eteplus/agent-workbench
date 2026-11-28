import type { AgentProfile, ChildRole } from '#base/types';

export type AgentRuntimeHandle = {
  agentName: string;
  paneId?: string;
  sessionId?: string;
  sessionFile?: string | null;
};

export type AgentPresenceStatus = 'idle' | 'busy' | 'exited' | 'unknown';

export type AllocateWorkspacePaneRequest = {
  taskId: string;
  role: ChildRole;
  repositoryRoot: string;
  mainPaneId?: string | null;
  knownPaneIds?: ReadonlySet<string>;
};

export type StartAgentSessionRequest = {
  agentName: string;
  paneId: string;
  role: ChildRole;
  taskDirectory: string;
  extensionPath: string;
  profile: AgentProfile;
  timeoutMilliseconds?: number;
  knownSessionIds: ReadonlySet<string>;
  isCancelled: () => boolean;
};

export type ClosePaneRequest = {
  paneId: string;
  expectedAgentName?: string;
  expectedSessionFile?: string | null;
  mainPaneId?: string | null;
  allowEmptyOrphan?: boolean;
};

export interface AgentRuntimePort {
  listLiveAgents(): Promise<AgentRuntimeHandle[]>;
  allocateWorkspacePane(request: AllocateWorkspacePaneRequest): Promise<string>;
  startAgentSession(request: StartAgentSessionRequest): Promise<AgentRuntimeHandle>;
  sendPrompt(handle: AgentRuntimeHandle, promptText: string): Promise<void>;
  inspectAgentStatus(handle: AgentRuntimeHandle): Promise<AgentPresenceStatus>;
  hasPromptReceipt(
    handle: AgentRuntimeHandle,
    marker: string,
    offsetBytes: number,
  ): Promise<boolean>;
  closePaneIfUnused(request: ClosePaneRequest): Promise<'closed' | 'unverified' | 'skipped'>;
}
