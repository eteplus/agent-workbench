import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

import { initializeBaseline } from '#adapters/workspace/shared-workspace-provider';
import { createTaskWorktree } from '#adapters/workspace/worktree-workspace-provider';
import { getCurrentTimestamp } from '#base/clock';
import { hashBytes, hashJson } from '#base/crypto';
import { assertCondition } from '#base/errors';
import { writeFileAtomically } from '#base/fs';
import { isNonEmptyText, isPlainObject } from '#base/guards';
import {
  isChildRole,
  isRole,
  type AgentDescriptor,
  type ApprovalKind,
  type ApprovalRecord,
  type CheckpointRecord,
  type CheckpointSummary,
  type ChildRole,
  type DecisionRecord,
  type DecisionStatus,
  type GitState,
  type Role,
  type RuntimeConfig,
  type SessionRecord,
  type TaskSnapshot,
  type UserEvidence,
  type WorkspaceMode,
} from '#base/types';
import { getCurrentRunForRole, isDispatchPending, isTerminalTask } from '#domain/gates';
import {
  formatScopeDescription,
  getTaskWorkingRoot,
  isPathInScope,
  isRepoRelativePath,
  isValidAllowedPaths,
} from '#domain/paths';
import { mergeDefaultPolicy, validateProjectProfile } from '#domain/profile';
import { formatTaskGoalPreview, parseTaskGoal } from '#domain/task-goal';
import {
  computeTreeHash,
  findProjectRoot,
  isGitIgnored,
  isValidGitState,
  readGitState,
  runGit,
  runGitSafe,
  splitNullSeparatedPaths,
} from '#git/client';
import {
  createTaskStore,
  getStateDbPath,
  loadTask,
  updateTaskInTransaction,
} from '#store/sqlite-store';

function getContractTitle(role: ChildRole): string {
  if (role === 'implementer') {
    return '实施任务单';
  }
  if (role === 'reviewer') {
    return '独立审查任务单';
  }
  if (role === 'researcher') {
    return '调研任务单';
  }
  return '测试任务单';
}

function getRoleInstructions(role: ChildRole): string {
  if (role === 'implementer') {
    return '只修改允许范围内的文件，保留你接手前已有的本地改动，不暂存、不提交、不切分支。读取文件和搜索代码优先使用 read、grep 或 codemode，不要为单步查看反复调用 bash。不要在 /tmp 等外部目录解压仓库并创建或改写指向主仓库 node_modules 的符号链接（对照基线代码只读使用 git show）。修改完成后最多执行一次完整验证，没有新增改动时不要重复执行；项目配置的固定检查用 workflow_check 记录。完成本轮后写好报告并调用 workflow_finish，程序会自动保存允许范围内的本次改动记录。';
  }
  if (role === 'reviewer') {
    return '审查角色不修改业务代码。先调用 workflow_diff 获取全部改动文件列表，随后尽量通过 1 到 2 次 codemode 并发脚本或单轮并行工具调用，一次性读取全部改动文件、相关代码并执行只读检查；不要对同一文件分多次小段读取，也不要为单条查看反复调用 bash。需要查看任务开始前的原始内容时调用 workflow_initial_read。报告里写清结论（pass/rework/fail/human）和依据，完成后调用 workflow_finish。如果审查期间代码发生变动无法确认，填 status=blocked、verdict=human。';
  }
  return '只做调研或验证，不修改业务代码；把结论和验证依据写入本轮指定报告后调用 workflow_finish。';
}

function buildRoleContract(role: ChildRole, goal: string): string {
  return `# ${getContractTitle(role)}

目标：${goal}

先阅读 task.json、plan.md 和项目 AGENTS.md。只执行本轮 Run ID 对应的任务指令，不要沿用上一轮的结论或批准。本轮唯一允许写入的任务文件是指令里给出的报告路径，不能直接编辑 state.db 或 task.json。

${getRoleInstructions(role)}

使用 codemode 时，tools 是内置对象，不要声明同名变量（例如 const tools = ...）；searchTools('关键词') 只接受字符串参数；解析 JSON 文件时优先用 bash 配合 jq，或在解析前先去掉分页提示行。

报告中必须单独占一行写明 \`Run ID: <本轮 Run ID>\`（审查报告另需单独一行写明 \`Review Verdict: <结论>\`）。调用 workflow_finish 成功后立即结束本轮回复，不要继续调用工具。
`;
}

export function listExistingChangesInScope(
  repo: string,
  allowedPaths: readonly string[] = [],
): string[] {
  const realRepo = realpathSync(repo);
  const tracked = splitNullSeparatedPaths(
    runGit(realRepo, ['diff', '--name-only', '--no-renames', '-z', 'HEAD', '--', ...allowedPaths]),
  );
  const untracked = splitNullSeparatedPaths(
    runGit(realRepo, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...allowedPaths]),
  );
  return [...new Set([...tracked, ...untracked])]
    .filter(
      (relativePath) =>
        isRepoRelativePath(relativePath) && isPathInScope(allowedPaths, relativePath),
    )
    .sort();
}

export function createTask(params: {
  repo: string;
  goal: string;
  profile: unknown;
  evidence: UserEvidence;
  workspaceMode?: WorkspaceMode;
}): TaskSnapshot {
  const realRepo = findProjectRoot(params.repo);
  const profile = validateProjectProfile(params.profile);
  const normalizedGoal = parseTaskGoal(params.goal);
  const workspaceMode: WorkspaceMode = params.workspaceMode ?? profile.workspaceMode ?? 'shared';

  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
  let taskId = '';
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = `${stamp}-${hashBytes(randomUUID()).slice(0, 6)}`;
    if (!existsSync(resolve(realRepo, '.agents/workflow/tasks', candidate))) {
      taskId = candidate;
      break;
    }
  }
  assertCondition(taskId.length > 0, 'task_id_generation_failed');

  const taskDir = resolve(realRepo, '.agents/workflow/tasks', taskId);
  assertCondition(
    isGitIgnored(realRepo, `.agents/workflow/tasks/${taskId}/task.json`),
    'task_directory_must_be_git_ignored',
  );
  if (workspaceMode === 'worktree') {
    assertCondition(
      isGitIgnored(realRepo, `.agents/workflow/worktrees/${taskId}/.keep`),
      'worktree_directory_must_be_git_ignored',
    );
  }
  for (const relativeDir of ['.agents', '.agents/workflow', '.agents/workflow/tasks']) {
    assertCondition(
      !lstatSync(resolve(realRepo, relativeDir), { throwIfNoEntry: false })?.isSymbolicLink(),
      'task_directory_symlink_forbidden',
    );
  }
  mkdirSync(taskDir, { recursive: true, mode: 0o700 });

  const repoGitStart = readGitState(realRepo);
  const worktreeCreated =
    workspaceMode === 'worktree'
      ? createTaskWorktree({
          repositoryRoot: realRepo,
          taskId,
          baseCommit: repoGitStart.head,
        })
      : null;
  const gitStart = worktreeCreated?.gitStart ?? repoGitStart;

  const agents: Partial<Record<ChildRole, AgentDescriptor>> = {};
  for (const [roleKey, agentProfile] of Object.entries(profile.agents)) {
    const role = roleKey as ChildRole;
    if (!agentProfile) {
      continue;
    }
    const contractPath = resolve(taskDir, `${role}-contract.md`);
    agents[role] = {
      ...agentProfile,
      name: `wf-${hashJson({ repo: realRepo, id: taskId }).slice(0, 12)}-${role}`,
      contract: contractPath,
    };
  }

  const createdAt = getCurrentTimestamp();
  const initialSnapshot: TaskSnapshot = {
    id: taskId,
    taskDir,
    repo: realRepo,
    base: repoGitStart.head,
    goal: normalizedGoal,
    stage: 'active',
    stopStatus: null,
    status: 'working',
    flowTemplate: profile.flowTemplate,
    workspaceMode,
    worktreePath: worktreeCreated?.worktreePath ?? null,
    worktreeBranch: worktreeCreated?.worktreeBranch ?? null,
    allowedPaths: [...profile.allowedPaths],
    scopeEvidence: params.evidence,
    constraints: [
      ...profile.constraints,
      '保留本地已有改动与暂存；未经你明确授权，不提交、不推送、不向外部系统发布内容',
    ],
    checks: profile.checks,
    policy: mergeDefaultPolicy(profile.policy),
    agents,
    gitStart,
    baseline: null,
    writer: null,
    entry: {
      mainSessionId: null,
      handoffPending: null,
      panes: {},
      operation: null,
      reworks: 0,
      nudges: {},
      mainReview: null,
      revalidation: null,
      replacements: {},
      deliveredAt: null,
      stopReason: null,
      cleanup: null,
    },
    runs: [],
    approvals: [],
    decisions: [],
    sessions: [],
    checkAttempts: [],
    notifications: [],
    history: [
      {
        kind: 'task_created',
        payload: { goal: normalizedGoal, base: repoGitStart.head },
        createdAt,
      },
    ],
    diffArtifacts: null,
    deliveryResult: null,
    artifactRetention: profile.artifactRetention,
    artifactCleanup: null,
    checkpoint: null,
    retiredSessions: [],
    revision: 1,
    createdAt,
    updatedAt: createdAt,
  };

  try {
    createTaskStore(initialSnapshot);

    writeFileAtomically(
      resolve(taskDir, 'plan.md'),
      `# 任务计划\n\n目标：${initialSnapshot.goal}\n\n允许修改范围：${formatScopeDescription(initialSnapshot.allowedPaths)}\n\n主会话先核对需求和验收标准，再补充具体实施与验证步骤；遇到影响范围或方案的问题先询问用户。\n`,
      0o600,
    );
    for (const [roleKey, descriptor] of Object.entries(agents)) {
      if (!descriptor) {
        continue;
      }
      writeFileAtomically(
        descriptor.contract,
        buildRoleContract(roleKey as ChildRole, initialSnapshot.goal),
        0o600,
      );
    }

    initializeBaseline(taskDir);
    return loadTask(taskDir);
  } catch (error) {
    if (worktreeCreated?.worktreePath) {
      runGitSafe(realRepo, ['worktree', 'remove', worktreeCreated.worktreePath]);
    }
    throw error;
  }
}

export function listProjectTasks(repo: string): TaskSnapshot[] {
  const realRepo = findProjectRoot(repo);
  const directory = resolve(realRepo, '.agents/workflow/tasks');
  if (!existsSync(directory)) {
    return [];
  }
  const results: TaskSnapshot[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })
    .filter((item) => item.isDirectory())
    .sort((left, right) => right.name.localeCompare(left.name))) {
    const dir = resolve(directory, entry.name);
    if (!existsSync(getStateDbPath(dir))) {
      continue;
    }
    try {
      results.push(loadTask(dir));
    } catch {
      // 跳过损坏或无法读取的目录，不阻塞任务列表展示。
    }
  }
  return results;
}

export function validateRuntimeConfig(raw: unknown): { config: RuntimeConfig; task: TaskSnapshot } {
  assertCondition(isPlainObject(raw), 'workflow_config_invalid');
  assertCondition(
    typeof raw.taskDir === 'string' && raw.taskDir.trim().length > 0 && isRole(raw.role),
    'workflow_config_invalid',
  );
  const task = loadTask(raw.taskDir);
  const config: RuntimeConfig = {
    taskDir: task.taskDir,
    role: raw.role,
    ...(typeof raw.phase === 'string' ? { phase: raw.phase } : {}),
    ...(typeof raw.notify === 'boolean' ? { notify: raw.notify } : {}),
    ...(typeof raw.family === 'string' || raw.family === null ? { family: raw.family } : {}),
    ...(typeof raw.expectedResponseModel === 'string' || raw.expectedResponseModel === null
      ? { expectedResponseModel: raw.expectedResponseModel }
      : {}),
    ...(typeof raw.activationId === 'string' ? { activationId: raw.activationId } : {}),
  };
  return { config, task };
}

export function assertMainSessionOwner(task: TaskSnapshot, mainSessionId?: string): void {
  assertCondition(
    !task.entry.mainSessionId || task.entry.mainSessionId === mainSessionId,
    'task_attached_to_other_main',
  );
  assertCondition(
    !mainSessionId || !task.retiredSessions.includes(mainSessionId),
    'session_retired',
  );
}

function readSessionLength(sessionFile: string | null | undefined): number {
  if (!sessionFile || !existsSync(sessionFile)) {
    return 0;
  }
  const bytes = readFileSync(sessionFile);
  assertCondition(!bytes.length || bytes.at(-1) === 10, 'session_boundary_requires_complete_line');
  return bytes.length;
}

export function attachSessionToTask(params: {
  taskDir: string;
  role: Role;
  sessionId: string;
  sessionFile?: string | null;
  observationsFile?: string | null;
  phase?: string;
}): TaskSnapshot {
  const { task } = updateTaskInTransaction(params.taskDir, (draft) => {
    assertCondition(!draft.retiredSessions.includes(params.sessionId), 'session_retired');
    if (params.role === 'main') {
      if (draft.entry.handoffPending) {
        const oldSessionId = draft.entry.handoffPending.fromSessionId;
        if (oldSessionId !== params.sessionId) {
          if (!draft.retiredSessions.includes(oldSessionId)) {
            draft.retiredSessions.push(oldSessionId);
          }
          draft.entry.mainSessionId = params.sessionId;
          draft.entry.handoffPending = null;
          draft.history.push({
            kind: 'main_handoff_completed',
            role: 'main',
            sessionId: params.sessionId,
            payload: { fromSessionId: oldSessionId, toSessionId: params.sessionId },
            createdAt: getCurrentTimestamp(),
          });
        }
      } else {
        assertMainSessionOwner(draft, params.sessionId);
        draft.entry.mainSessionId = params.sessionId;
      }
    }

    const byteLength = readSessionLength(params.sessionFile);
    const existing = draft.sessions.find((item) => item.sessionId === params.sessionId);
    if (existing) {
      const last = existing.intervals.at(-1);
      if (last && last.endBytes !== undefined) {
        existing.intervals.push({ startBytes: byteLength });
      }
      if (params.sessionFile) {
        existing.sessionFile = params.sessionFile;
      }
      if (params.observationsFile) {
        existing.observationsFile = params.observationsFile;
      }
    } else {
      const record: SessionRecord = {
        sessionId: params.sessionId,
        role: params.role,
        sessionFile: params.sessionFile ?? null,
        startBytes: byteLength,
        intervals: [{ startBytes: byteLength }],
        observationsFile: params.observationsFile ?? null,
        phase: params.phase ?? params.role,
        reason: 'mixed',
        actualProvider: null,
        actualModel: null,
        actualModelSource: 'unknown',
        observedFamily: null,
        thinkingLevel: null,
        providerThinkingLevel: null,
        modelEvidenceRunId: null,
      };
      draft.sessions.push(record);
    }
  });
  return task;
}

export function sealSessionInterval(params: {
  taskDir: string;
  sessionId: string;
  sessionFile?: string | null;
}): void {
  const byteLength = readSessionLength(params.sessionFile);
  updateTaskInTransaction(params.taskDir, (draft) => {
    const item = draft.sessions.find((entry) => entry.sessionId === params.sessionId);
    if (!item) {
      return;
    }
    const last = item.intervals.at(-1);
    if (!last || last.endBytes !== undefined) {
      return;
    }
    assertCondition(byteLength >= last.startBytes, 'session_close_source_truncated');
    last.endBytes = byteLength;
  });
}

export function leaveMainSession(params: {
  taskDir: string;
  mainSessionId: string;
  mainSessionFile?: string | null;
  force?: boolean;
}): TaskSnapshot {
  const byteLength = readSessionLength(params.mainSessionFile);
  const { task } = updateTaskInTransaction(params.taskDir, (draft) => {
    assertMainSessionOwner(draft, params.mainSessionId);
    if (!params.force) {
      assertCondition(
        !draft.runs.some((run) => run.status === 'running') &&
          !isDispatchPending(draft.entry.operation),
        'stop_or_resolve_runs_before_leave',
      );
    }
    const session = draft.sessions.find((item) => item.sessionId === params.mainSessionId);
    const last = session?.intervals.at(-1);
    if (last && last.endBytes === undefined) {
      assertCondition(byteLength >= last.startBytes, 'session_close_source_truncated');
      last.endBytes = byteLength;
    }
    draft.entry.mainSessionId = null;
  });
  return task;
}

export function beginMainHandoff(taskDir: string, fromSessionId: string): TaskSnapshot {
  const { task } = updateTaskInTransaction(taskDir, (draft) => {
    assertMainSessionOwner(draft, fromSessionId);
    assertCondition(
      !draft.runs.some((run) => run.status === 'running') &&
        !isDispatchPending(draft.entry.operation),
      'stop_or_resolve_runs_before_handoff',
    );
    draft.entry.handoffPending = {
      fromSessionId,
      startedAt: getCurrentTimestamp(),
    };
  });
  return task;
}

export function cancelMainHandoff(taskDir: string, fromSessionId: string): TaskSnapshot {
  const { task } = updateTaskInTransaction(taskDir, (draft) => {
    if (draft.entry.handoffPending?.fromSessionId === fromSessionId) {
      draft.entry.handoffPending = null;
      draft.entry.mainSessionId = fromSessionId;
    }
  });
  return task;
}

export function adoptMainSession(params: {
  taskDir: string;
  newSessionId: string;
  reason: string;
}): { task: TaskSnapshot; previousSessionId: string | null } {
  assertCondition(isNonEmptyText(params.reason, 500), 'adopt_reason_required');
  const { task, result } = updateTaskInTransaction(params.taskDir, (draft) => {
    assertCondition(!isTerminalTask(draft), 'task_already_terminal');
    assertCondition(!draft.retiredSessions.includes(params.newSessionId), 'session_retired');
    const previousSessionId = draft.entry.mainSessionId;
    if (previousSessionId && previousSessionId !== params.newSessionId) {
      if (!draft.retiredSessions.includes(previousSessionId)) {
        draft.retiredSessions.push(previousSessionId);
      }
    }
    draft.entry.mainSessionId = params.newSessionId;
    draft.entry.handoffPending = null;
    draft.history.push({
      kind: 'main_adopted',
      role: 'main',
      sessionId: params.newSessionId,
      payload: {
        previousMainSessionId: previousSessionId,
        newMainSessionId: params.newSessionId,
        reason: params.reason.trim(),
      },
      createdAt: getCurrentTimestamp(),
    });
    return previousSessionId;
  });
  return { task, previousSessionId: result };
}

export function approveRoleReplacement(params: {
  taskDir: string;
  mainSessionId: string;
  role: ChildRole;
  reason: string;
}): TaskSnapshot {
  assertCondition(isChildRole(params.role), 'invalid_role');
  assertCondition(isNonEmptyText(params.reason, 500), 'replacement_reason_required');
  const { task } = updateTaskInTransaction(params.taskDir, (draft) => {
    assertMainSessionOwner(draft, params.mainSessionId);
    assertCondition(!isDispatchPending(draft.entry.operation), 'dispatch_uncertain_do_not_retry');
    const current = getCurrentRunForRole(draft, params.role);
    assertCondition(!current || current.status !== 'running', 'finish_or_stop_role_before_replace');
    const now = getCurrentTimestamp();
    draft.entry.replacements[params.role] = {
      role: params.role,
      reason: params.reason.trim(),
      ...(current ? { previousRunId: current.runId } : {}),
      approvedBySessionId: params.mainSessionId,
      approvedAt: now,
    };
    draft.history.push({
      kind: 'role_replacement_approved',
      role: params.role,
      runId: current?.runId,
      sessionId: params.mainSessionId,
      payload: { role: params.role, reason: params.reason.trim() },
      createdAt: now,
    });
  });
  return task;
}

export const DECISION_CUSTOM_OPTION = '其他（自由输入）';

export function recordDecision(params: {
  taskDir: string;
  mainSessionId: string;
  id: string;
  question: string;
  recommendation?: string;
  options?: string[];
  recommendedOption?: string;
  status: DecisionStatus;
  answer?: string;
  answerKind?: 'option' | 'custom';
}): DecisionRecord {
  assertCondition(/^[A-Za-z0-9_-]{1,60}$/.test(params.id), 'invalid_decision_id');
  assertCondition(isNonEmptyText(params.question, 4000), 'decision_question_required');
  if (params.recommendation !== undefined) {
    assertCondition(params.recommendation.length <= 4000, 'decision_recommendation_too_long');
  }
  const options = params.options?.map((item) => item.trim());
  if (options !== undefined) {
    assertCondition(
      options.length >= 2 &&
        options.length <= 8 &&
        options.every((item) => isNonEmptyText(item, 200)) &&
        new Set(options).size === options.length &&
        !options.includes(DECISION_CUSTOM_OPTION),
      'decision_options_invalid',
    );
  }
  if (params.recommendedOption !== undefined) {
    assertCondition(
      options !== undefined && options.includes(params.recommendedOption),
      'decision_recommended_option_invalid',
    );
  }
  if (params.answer !== undefined) {
    assertCondition(
      params.answer.length <= 4000 &&
        (params.status === 'answered' || params.status === 'rejected'),
      'decision_answer_invalid',
    );
  }
  if (params.answerKind !== undefined) {
    assertCondition(
      params.status === 'answered' && params.answer !== undefined,
      'decision_answer_kind_invalid',
    );
  }
  assertCondition(
    params.status !== 'answered' ||
      (params.answer !== undefined && params.answerKind !== undefined),
    'decision_answer_required',
  );
  const historyKind = {
    proposed: 'decision_proposed',
    confirmed: 'decision_confirmed',
    answered: 'decision_answered',
    rejected: 'decision_rejected',
  }[params.status];
  const { result } = updateTaskInTransaction(params.taskDir, (draft) => {
    assertMainSessionOwner(draft, params.mainSessionId);
    const now = getCurrentTimestamp();
    const record: DecisionRecord = {
      id: params.id,
      question: params.question.trim(),
      ...(params.recommendation?.trim() ? { recommendation: params.recommendation.trim() } : {}),
      ...(options ? { options } : {}),
      ...(params.recommendedOption ? { recommendedOption: params.recommendedOption } : {}),
      status: params.status,
      ...(params.answer?.trim() ? { answer: params.answer.trim() } : {}),
      ...(params.answerKind ? { answerKind: params.answerKind } : {}),
      updatedAt: now,
    };
    const index = draft.decisions.findIndex((item) => item.id === params.id);
    if (index >= 0) {
      draft.decisions[index] = record;
    } else {
      draft.decisions.push(record);
    }
    draft.history.push({
      kind: historyKind,
      role: 'main',
      sessionId: params.mainSessionId,
      payload: record,
      createdAt: now,
    });
    return record;
  });
  return result;
}

export function recordApproval(
  taskDir: string,
  input: {
    kind: ApprovalKind;
    taskId?: string;
    runId?: string;
    tree?: string;
    scope?: string[];
    gitState?: GitState;
    actionDigest?: string;
    evidence?: { quote?: string; reference?: string };
    source?: string;
  },
): ApprovalRecord {
  assertCondition(['scope', 'code', 'external'].includes(input.kind), 'invalid_approval_kind');
  const { result } = updateTaskInTransaction(taskDir, (draft) => {
    if (input.taskId !== undefined) {
      assertCondition(input.taskId === draft.id, 'approval_task_mismatch');
    }
    if (input.kind === 'code') {
      assertCondition(
        typeof input.tree === 'string' && /^[0-9a-f]{40}$/.test(input.tree),
        'approval_tree_required',
      );
      assertCondition(isValidGitState(input.gitState), 'approval_git_state_required');
      assertCondition(isNonEmptyText(input.runId, 200), 'approval_run_required');
    }
    if (input.kind === 'scope') {
      assertCondition(isValidAllowedPaths(input.scope), 'approval_scope_invalid');
    }
    if (input.kind === 'external') {
      assertCondition(
        typeof input.actionDigest === 'string' && /^[0-9a-f]{64}$/.test(input.actionDigest),
        'approval_action_digest_required',
      );
    }
    const now = getCurrentTimestamp();
    const record: ApprovalRecord = {
      id: hashJson({
        kind: input.kind,
        taskId: draft.id,
        runId: input.runId,
        tree: input.tree,
        actionDigest: input.actionDigest,
        seq: draft.approvals.length,
      }).slice(0, 16),
      kind: input.kind,
      taskId: draft.id,
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.tree ? { tree: input.tree } : {}),
      ...(input.scope ? { scope: [...input.scope] } : {}),
      ...(input.gitState ? { gitState: input.gitState } : {}),
      ...(input.actionDigest ? { actionDigest: input.actionDigest } : {}),
      ...(input.evidence ? { evidence: input.evidence } : {}),
      ...(input.source ? { source: input.source } : {}),
      recordedAt: now,
    };
    draft.approvals.push(record);
    draft.history.push({
      kind: 'approval_recorded',
      runId: record.runId,
      payload: { id: record.id, kind: record.kind, tree: record.tree ?? null },
      createdAt: now,
    });
    return record;
  });
  return result;
}

export function saveCheckpoint(taskDir: string, summary: unknown): CheckpointRecord {
  assertCondition(isPlainObject(summary), 'checkpoint_summary_invalid');
  function requireStringArray(value: unknown, field: string): string[] {
    assertCondition(
      Array.isArray(value) && value.every((item) => typeof item === 'string'),
      `checkpoint_field_invalid:${field}`,
    );
    return value;
  }
  const { result } = updateTaskInTransaction(taskDir, (draft) => {
    if (summary.goal !== undefined) {
      assertCondition(typeof summary.goal === 'string', 'checkpoint_field_invalid:goal');
    }
    assertCondition(typeof summary.review === 'string', 'checkpoint_field_invalid:review');
    const clean: CheckpointSummary = {
      goal: draft.goal,
      constraints: requireStringArray(summary.constraints, 'constraints'),
      decisions: requireStringArray(summary.decisions, 'decisions'),
      unresolved: requireStringArray(summary.unresolved, 'unresolved'),
      checks: requireStringArray(summary.checks, 'checks'),
      risks: requireStringArray(summary.risks, 'risks'),
      evidence: requireStringArray(summary.evidence, 'evidence'),
      review: summary.review,
    };
    const record: CheckpointRecord = {
      ...clean,
      tree: computeTreeHash(getTaskWorkingRoot(draft), draft.base),
      savedAt: getCurrentTimestamp(),
    };
    draft.checkpoint = record;
    return record;
  });
  return result;
}

export function buildRecoveryText(taskDir: string): string {
  const task = loadTask(taskDir);
  const lines = [
    `任务：${task.id}（目标：${formatTaskGoalPreview(task.goal, { maxLength: 600, maxLines: 8 })}）`,
    `状态：${task.status}；版本：${computeTreeHash(getTaskWorkingRoot(task), task.base)}`,
    `允许范围：${formatScopeDescription(task.allowedPaths)}`,
  ];
  if (task.decisions.length > 0) {
    lines.push(
      `已记录决定：${task.decisions
        .map(
          (item) =>
            `${item.id}[${item.status}${item.answer ? `:${item.answer.slice(0, 80)}` : ''}]`,
        )
        .join('、')}`,
    );
  }
  if (task.approvals.length > 0) {
    lines.push(
      `已记录批准：${task.approvals.map((item) => `${item.kind}(${item.tree ?? item.id})`).join('、')}`,
    );
  }
  if (task.checkpoint) {
    lines.push(`检查点审查摘要：${task.checkpoint.review || '无'}`);
    if (task.checkpoint.unresolved.length > 0) {
      lines.push(`待解决项：${task.checkpoint.unresolved.join('；')}`);
    }
  }
  return lines.join('\n');
}
