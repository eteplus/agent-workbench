export const ALL_ROLES = ['main', 'implementer', 'reviewer', 'researcher', 'tester'] as const;
export const CHILD_ROLES = ['implementer', 'reviewer', 'researcher', 'tester'] as const;

export type Role = (typeof ALL_ROLES)[number];
export type ChildRole = (typeof CHILD_ROLES)[number];

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ALL_ROLES as readonly string[]).includes(value);
}

export function isChildRole(value: unknown): value is ChildRole {
  return typeof value === 'string' && (CHILD_ROLES as readonly string[]).includes(value);
}

export type TaskStage =
  | 'active'
  | 'in_review'
  | 'awaiting_approval'
  | 'escalated'
  | 'delivered'
  | 'stopped';

export type StopStatus = 'blocked' | 'failed' | 'cancelled';

export type TaskStatus = 'working' | 'ready' | StopStatus;
export type ApprovalKind = 'scope' | 'code' | 'external' | 'delivery';
export type FlowTemplate = 'code-review' | 'research-code-review';
export type ArtifactRetention = 'compact' | 'audit';
export type WorkspaceMode = 'shared' | 'worktree';

export type ReviewRequirement =
  | 'none'
  | 'main_or_independent'
  | 'independent'
  | 'cross_family_independent';

export type VerificationBaseline = {
  requiredChecks: '*' | string[];
  reviewRequirement: ReviewRequirement;
};

export type DeliveryAction = 'local_only' | 'git_commit' | 'git_push';

export type DeliveryPolicy = {
  action: DeliveryAction;
  requireUserApproval: boolean;
  protectedBranches: string[];
  remoteName?: string;
  commitMessageTemplate?: string;
};

export type DeliveryExecutionStatus =
  | 'skipped_local_only'
  | 'committed'
  | 'pushed'
  | 'committed_push_failed';

export type DeliveryExecutionResult = {
  action: DeliveryAction;
  status: DeliveryExecutionStatus;
  branch: string | null;
  commitHash: string | null;
  committedPaths: string[];
  remoteName: string | null;
  executedAt: string;
  errorMessage?: string | null;
};

export type WorktreeCleanupResult = {
  removed: boolean;
  preservedReason?: string | null;
  worktreePath: string;
  worktreeBranch: string | null;
};

export type RunTerminalStatus = 'done' | 'partial' | 'blocked' | 'failed';
export type RunStatus = 'running' | 'cancelled' | RunTerminalStatus;
export type ReviewVerdict = 'pass' | 'rework' | 'fail' | 'human';
export type RunVerdict = 'na' | ReviewVerdict;

export type DispatchPhase =
  | 'reserve'
  | 'list'
  | 'create_pane'
  | 'start_agent'
  | 'observe_session'
  | 'verify_owner'
  | 'send_prompt';

export type DispatchStatus =
  | 'preparing'
  | 'sending'
  | 'uncertain'
  | 'sent'
  | 'aborted_no_prompt_sent';

export const DISPATCH_HISTORY_KINDS = ['dispatch', 'rework', 'resume', 'revalidation'] as const;
export type DispatchHistoryKind = (typeof DISPATCH_HISTORY_KINDS)[number];

export type DispatchOperation = {
  id: string;
  role: ChildRole;
  kind: DispatchHistoryKind;
  status: DispatchStatus;
  phase: DispatchPhase;
  runId?: string;
  incrementedReworks?: boolean;
  createdPane?: boolean;
  createdPaneId?: string;
  error?: string;
  resolvedBy?: 'transcript_receipt' | 'user_confirmed' | 'no_prompt_sent' | 'auto_compensated';
  resolvedAt?: string;
};

export type EvidenceFileState = {
  kind: 'file' | 'link' | 'absent';
  mode?: number;
  sha256?: string;
};

export type EvidencePathState = {
  before: EvidenceFileState;
  after: EvidenceFileState;
};

export type ImplementationEvidence = {
  repo: string;
  base: string;
  allowedPaths: string[];
  baselineManifest: string;
  baselineDigest: string;
  changedPaths: Record<string, EvidencePathState>;
  createdAt: string;
  digest: string;
};

export type ModelEvidence = {
  runId: string;
  sessionId: string;
  models: string[];
  issues: string[];
  observations: number;
  actualModelSource: 'assistant.responseModel' | 'unknown';
  expectedResponseModel: string | null;
  family: string | null;
  frozen: boolean;
  valid: boolean;
};

export type RunRecord = {
  runId: string;
  role: ChildRole;
  generation: number;
  status: RunStatus;
  verdict?: RunVerdict;
  phase: string;
  reason: string;
  resultReason?: string;
  thinking: string;
  sessionId: string;
  sessionFile: string;
  offsetBytes: number;
  prefixHash: string;
  reportPath: string;
  paneId?: string;
  agentName?: string;
  initialTree: string;
  tree?: string;
  reportDigest?: string;
  sessionLength?: number;
  sessionDigest?: string;
  implementationRunId?: string;
  implementationEvidence?: ImplementationEvidence;
  modelEvidence?: ModelEvidence;
  startedAt: string;
  finishedAt?: string;
  cancelledAt?: string;
};

export type FixedCheck = {
  argv: string[];
  timeoutMs?: number;
  graceMs?: number;
};

export type CheckFailureLine = {
  line: number;
  text: string;
};

export type CheckTermination =
  | 'cancelled'
  | 'spawn_error'
  | 'signal'
  | 'descendants_remaining'
  | 'timeout'
  | 'ownership_record_failed'
  | 'controller_crashed'
  | null;

export type CheckAttemptRecord = {
  attemptId: string;
  checkName: string;
  ownerPid: number;
  ownerStartedAt?: string | null;
  processGroupId: number | null;
  status: 'running' | 'passed' | 'failed' | 'crashed';
  exitCode: number | null;
  tree: string;
  afterTree: string | null;
  logPath: string;
  logDigest: string | null;
  termination: CheckTermination;
  evidenceComplete: boolean;
  cleanupVerified: boolean;
  cleanupError: string | null;
  failureLines: CheckFailureLine[];
  isActive: boolean;
  startedAt: string;
  finishedAt: string | null;
  resolvedAt: string | null;
};

export type GitState = {
  head: string;
  branch: string | null;
  index: string;
};

export type ApprovalEvidence = {
  quote?: string;
  reference?: string;
};

export type ApprovalRecord = {
  id: string;
  kind: ApprovalKind;
  taskId: string;
  runId?: string;
  tree?: string;
  scope?: string[];
  gitState?: GitState;
  actionDigest?: string;
  evidence?: ApprovalEvidence;
  source?: string;
  recordedAt: string;
};

export type DecisionStatus = 'proposed' | 'confirmed' | 'answered' | 'rejected';

export type DecisionRecord = {
  id: string;
  question: string;
  recommendation?: string;
  options?: string[];
  recommendedOption?: string;
  status: DecisionStatus;
  answer?: string;
  answerKind?: 'option' | 'custom';
  updatedAt: string;
};

export type SessionInterval = {
  startBytes: number;
  endBytes?: number;
};

export type SessionRecord = {
  sessionId: string;
  role: Role;
  sessionFile: string | null;
  startBytes: number;
  intervals: SessionInterval[];
  observationsFile: string | null;
  phase: string;
  reason: string;
  actualProvider: string | null;
  actualModel: string | null;
  actualModelSource: 'assistant.responseModel' | 'unknown';
  observedFamily: string | null;
  thinkingLevel: string | null;
  providerThinkingLevel: string | null;
  modelEvidenceRunId: string | null;
};

export type AgentProfile = {
  provider: string;
  model: string;
  thinking: string;
  family: string;
  expectedResponseModel?: string;
};

export type AgentDescriptor = AgentProfile & {
  name: string;
  contract: string;
  pane?: string;
};

export type ProjectPolicy = {
  requireCrossFamilyReview: boolean;
  maxReworks: number;
  contextTokens: number;
  toolChars: number;
  runBudgetSeconds?: number;
  verificationBaseline?: VerificationBaseline;
  delivery?: DeliveryPolicy;
};

export type ProjectProfile = {
  flowTemplate: FlowTemplate;
  workspaceMode?: WorkspaceMode;
  allowedPaths: string[];
  checks: Record<string, FixedCheck>;
  constraints: string[];
  artifactRetention: ArtifactRetention;
  agents: Partial<Record<ChildRole, AgentProfile>> & {
    implementer: AgentProfile;
    reviewer: AgentProfile;
  };
  policy: Partial<ProjectPolicy>;
};

export type UserEvidence = {
  quote?: string;
  reference?: string;
  existingChanges?: string[];
};

export type WriterLease = {
  role: 'implementer';
  sessionId: string;
  runId: string;
  acquiredAt: string;
};

export type BaselineRef = {
  digest: string;
  manifestPath: string;
};

export type BaselineItem = {
  kind: 'file' | 'link' | 'absent';
  mode?: number;
  sha256?: string;
  path: string;
};

export type BaselineManifest = {
  taskId: string;
  repo: string;
  base: string;
  tree: string;
  scopes: string[];
  repoWide: boolean;
  indexEntries: string;
  status: string;
  paths: Record<string, BaselineItem>;
};

export type DiffArtifacts = {
  taskId: string;
  base: string;
  baselineDigest: string;
  tree: string;
  patchPath: string;
  patchSha256: string;
  mainRequestedBySessionId?: string;
};

export type ArtifactCleanupState = {
  retention: ArtifactRetention;
  completedAt: string;
  deleted: string[];
  skipped: string[];
  summaryPath: string;
};

export type CheckpointSummary = {
  goal: string;
  constraints: string[];
  decisions: string[];
  unresolved: string[];
  checks: string[];
  risks: string[];
  evidence: string[];
  review: string;
};

export type CheckpointRecord = CheckpointSummary & {
  tree: string;
  savedAt: string;
};

export type MainReviewRecord = {
  id: string;
  mode: 'main';
  verdict: ReviewVerdict;
  reason: string;
  tree: string;
  implementationRunId: string;
  diffPatch: string;
  diffSha256: string;
  reviewerSessionId: string;
  recordedAt: string;
};

export type RevalidationRecord = {
  tree: string;
  previousRunId: string;
  previousReviewRunId: string;
  confirmedAt: string;
};

export type PaneRecord = {
  pane: string;
  operationId: string;
  created: boolean;
  closed?: boolean;
};

export type CleanupPaneResult = {
  role: ChildRole;
  pane: string;
  status: 'closed' | 'unverified' | 'error';
  reason?: string;
};

export type TaskCleanupState = {
  complete: boolean;
  completedAt: string;
  results: CleanupPaneResult[];
};

export type ReplacementApproval = {
  role: ChildRole;
  reason: string;
  previousRunId?: string;
  approvedBySessionId: string;
  approvedAt: string;
};

export type HandoffPending = {
  fromSessionId: string;
  startedAt: string;
};

export type NotificationRecord = {
  id: string;
  runId: string;
  status: string;
  verdict: RunVerdict | null;
  reportPath: string | null;
  createdAt: string;
  deliveredAt: string | null;
};

export type HistoryEvent = {
  seq?: number;
  eventId?: string;
  kind: string;
  operationId?: string;
  role?: Role;
  runId?: string;
  sessionId?: string;
  requiresDelivery?: boolean;
  deliveredAt?: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
};

export type TaskEntryState = {
  mainSessionId: string | null;
  handoffPending?: HandoffPending | null;
  panes: Partial<Record<ChildRole, PaneRecord>>;
  operation?: DispatchOperation | null;
  reworks: number;
  nudges: Record<string, number>;
  mainReview?: MainReviewRecord | null;
  revalidation?: RevalidationRecord | null;
  replacements: Partial<Record<ChildRole, ReplacementApproval>>;
  deliveredAt?: string | null;
  stopReason?: string | null;
  cleanup?: TaskCleanupState | null;
};

export type TaskSnapshot = {
  id: string;
  taskDir: string;
  repo: string;
  base: string;
  goal: string;
  stage: TaskStage;
  stopStatus?: StopStatus | null;
  status: TaskStatus;
  flowTemplate: FlowTemplate;
  workspaceMode?: WorkspaceMode;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  allowedPaths: string[];
  scopeEvidence: UserEvidence;
  constraints: string[];
  checks: Record<string, FixedCheck>;
  policy: ProjectPolicy;
  agents: Partial<Record<ChildRole, AgentDescriptor>>;
  gitStart: GitState;
  baseline: BaselineRef | null;
  writer: WriterLease | null;
  entry: TaskEntryState;
  runs: RunRecord[];
  approvals: ApprovalRecord[];
  decisions: DecisionRecord[];
  sessions: SessionRecord[];
  checkAttempts: CheckAttemptRecord[];
  notifications: NotificationRecord[];
  history: HistoryEvent[];
  diffArtifacts: DiffArtifacts | null;
  deliveryResult?: DeliveryExecutionResult | null;
  artifactRetention: ArtifactRetention;
  artifactCleanup: ArtifactCleanupState | null;
  checkpoint: CheckpointRecord | null;
  retiredSessions: string[];
  revision: number;
  createdAt: string;
  updatedAt: string;
};

export type RuntimeConfig = {
  taskDir: string;
  role: Role;
  phase?: string;
  notify?: boolean;
  family?: string | null;
  expectedResponseModel?: string | null;
  activationId?: string;
};

export type WorkflowPhase =
  | 'check_running'
  | 'check_cleanup_pending'
  | 'dispatch_uncertain'
  | 'running_child'
  | 'notifications_pending'
  | 'review_stale'
  | 'decisions_pending'
  | 'ready_to_implement'
  | 'ready_to_review'
  | 'rework_required'
  | 'review_escalated'
  | 'gate_failed'
  | 'awaiting_code_approval'
  | 'ready_to_deliver'
  | 'delivery_push_failed'
  | 'delivered_cleanup_pending'
  | 'delivered'
  | 'stopped';

export type WorkflowActionId =
  | 'view_status'
  | 'doctor'
  | 'sync'
  | 'approve_hint'
  | 'resolve_dispatch'
  | 'request_main_continue';

export type DerivedWorkflowState = {
  phase: WorkflowPhase;
  nextActor: 'main' | 'user' | 'system' | 'none';
  staleReviewTree: string | null;
  activeRuns: RunRecord[];
  pendingNotifications: NotificationRecord[];
  blockingReasons: string[];
  availableActions: WorkflowActionId[];
  nextHint: string;
};
