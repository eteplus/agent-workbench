import { assertCondition } from '#base/errors';
import { isNonEmptyText, isPlainObject } from '#base/guards';
import {
  CHILD_ROLES,
  type AgentProfile,
  type CheckAttemptRecord,
  type ChildRole,
  type DeliveryPolicy,
  type FixedCheck,
  type FlowTemplate,
  type ProjectPolicy,
  type ProjectProfile,
  type TaskSnapshot,
  type VerificationBaseline,
} from '#base/types';

import { isValidAllowedPaths } from './paths.ts';

export const DEFAULT_POLICY: ProjectPolicy = {
  requireCrossFamilyReview: false,
  maxReworks: 2,
  contextTokens: 160_000,
  toolChars: 32_000,
};

export function guessModelFamily(provider: unknown, model: unknown): string {
  const families: [RegExp, string][] = [
    [/claude|anthropic/i, 'claude'],
    [/\b(gpt|o1|o3|o4|codex|openai)/i, 'openai'],
    [/gemini|google/i, 'gemini'],
    [/deepseek/i, 'deepseek'],
    [/qwen/i, 'qwen'],
    [/grok|x[-_]?ai/i, 'xai'],
  ];
  for (const value of [model, provider]) {
    for (const [pattern, family] of families) {
      if (typeof value === 'string' && pattern.test(value)) {
        return family;
      }
    }
  }
  return '';
}

export function isKnownModelName(value: unknown): value is string {
  return (
    typeof value === 'string' && value.trim().length > 0 && value.trim().toLowerCase() !== 'unknown'
  );
}

export function describeFlowTemplate(template: FlowTemplate = 'code-review'): string {
  if (template === 'research-code-review') {
    return '先按需派调研角色查清情况，再派实施角色改代码，最后审查并由你批准后完成。';
  }
  return '由主会话确认目标和计划，派实施角色改代码，小改动由主会话审查、大改动派独立审查，最后由你批准后完成。';
}

export function isValidFixedChecks(checks: unknown): checks is Record<string, FixedCheck> {
  if (!isPlainObject(checks)) {
    return false;
  }
  for (const [name, item] of Object.entries(checks)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(name)) {
      return false;
    }
    if (!isPlainObject(item) || !Array.isArray(item.argv) || item.argv.length === 0) {
      return false;
    }
    if (
      !item.argv.every((arg) => typeof arg === 'string' && arg.length > 0 && arg.length <= 2000)
    ) {
      return false;
    }
    if (
      item.timeoutMs !== undefined &&
      (typeof item.timeoutMs !== 'number' ||
        !Number.isInteger(item.timeoutMs) ||
        item.timeoutMs <= 0)
    ) {
      return false;
    }
    if (
      item.graceMs !== undefined &&
      (typeof item.graceMs !== 'number' ||
        !Number.isInteger(item.graceMs) ||
        item.graceMs < 0 ||
        item.graceMs > 60_000)
    ) {
      return false;
    }
  }
  return true;
}

function parseVerificationBaseline(raw: unknown): VerificationBaseline {
  assertCondition(
    isPlainObject(raw),
    'project_profile_invalid: policy.verificationBaseline 必须是对象',
  );
  const requiredChecks = raw.requiredChecks ?? '*';
  assertCondition(
    requiredChecks === '*' ||
      (Array.isArray(requiredChecks) &&
        requiredChecks.every((item) => typeof item === 'string' && item.trim().length > 0)),
    'project_profile_invalid: policy.verificationBaseline.requiredChecks 必须是 "*" 或检查名称数组',
  );
  const reviewRequirement = raw.reviewRequirement ?? 'main_or_independent';
  assertCondition(
    reviewRequirement === 'none' ||
      reviewRequirement === 'main_or_independent' ||
      reviewRequirement === 'independent' ||
      reviewRequirement === 'cross_family_independent',
    'project_profile_invalid: policy.verificationBaseline.reviewRequirement 取值无效',
  );
  return {
    requiredChecks: requiredChecks === '*' ? '*' : [...new Set(requiredChecks)],
    reviewRequirement,
  };
}

function parseDeliveryPolicy(raw: unknown): DeliveryPolicy {
  assertCondition(isPlainObject(raw), 'project_profile_invalid: policy.delivery 必须是对象');
  const action = raw.action ?? 'local_only';
  assertCondition(
    action === 'local_only' || action === 'git_commit' || action === 'git_push',
    'project_profile_invalid: policy.delivery.action 只能填 local_only、git_commit 或 git_push',
  );
  const requireUserApproval = raw.requireUserApproval ?? true;
  assertCondition(
    typeof requireUserApproval === 'boolean',
    'project_profile_invalid: policy.delivery.requireUserApproval 必须是布尔值',
  );
  const protectedBranches = raw.protectedBranches ?? ['main', 'master'];
  assertCondition(
    Array.isArray(protectedBranches) &&
      protectedBranches.every((item) => isNonEmptyText(item, 200)),
    'project_profile_invalid: policy.delivery.protectedBranches 必须是非空分支名列表',
  );
  const remoteName = raw.remoteName;
  assertCondition(
    remoteName === undefined || isNonEmptyText(remoteName, 200),
    'project_profile_invalid: policy.delivery.remoteName 必须是非空字符串',
  );
  const commitMessageTemplate = raw.commitMessageTemplate;
  assertCondition(
    commitMessageTemplate === undefined || isNonEmptyText(commitMessageTemplate, 500),
    'project_profile_invalid: policy.delivery.commitMessageTemplate 必须是非空字符串',
  );
  return {
    action,
    requireUserApproval,
    protectedBranches: [...new Set(protectedBranches.map((item) => item.trim()))],
    ...(remoteName ? { remoteName: remoteName.trim() } : {}),
    ...(commitMessageTemplate ? { commitMessageTemplate: commitMessageTemplate.trim() } : {}),
  };
}

export function validateProjectProfile(raw: unknown): ProjectProfile {
  assertCondition(isPlainObject(raw), 'project_profile_invalid: 项目配置必须是 JSON 对象');

  const flowTemplate = (raw.flowTemplate ?? 'code-review') as FlowTemplate;
  assertCondition(
    flowTemplate === 'code-review' || flowTemplate === 'research-code-review',
    'project_profile_invalid: flowTemplate 只能填 code-review 或 research-code-review',
  );

  const workspaceMode = raw.workspaceMode ?? 'shared';
  assertCondition(
    workspaceMode === 'shared' || workspaceMode === 'worktree',
    'project_profile_invalid: workspaceMode 只能填 shared 或 worktree',
  );

  const allowedPaths = raw.allowedPaths === undefined ? [] : raw.allowedPaths;
  assertCondition(
    isValidAllowedPaths(allowedPaths),
    'profile_paths_invalid: allowedPaths 必须是仓库内相对路径列表，不能包含 ..、.git、.pi 或 .agents',
  );

  const artifactRetention = raw.artifactRetention ?? 'compact';
  assertCondition(
    artifactRetention === 'compact' || artifactRetention === 'audit',
    'project_profile_invalid: artifactRetention 只能填 compact 或 audit',
  );

  const checks = raw.checks === undefined ? {} : raw.checks;
  assertCondition(
    isValidFixedChecks(checks),
    'profile_checks_invalid: checks 的每一项都必须包含非空命令数组 argv',
  );

  const constraintsRaw = raw.constraints === undefined ? [] : raw.constraints;
  assertCondition(
    Array.isArray(constraintsRaw) && constraintsRaw.every((item) => isNonEmptyText(item, 1000)),
    'project_profile_invalid: constraints 必须是非空字符串列表',
  );

  assertCondition(
    isPlainObject(raw.agents),
    'project_roles_invalid: agents 必须配置 implementer 和 reviewer',
  );
  const rawAgents = raw.agents;
  assertCondition(
    rawAgents.implementer !== undefined && rawAgents.reviewer !== undefined,
    'project_roles_invalid: agents 必须包含 implementer 和 reviewer',
  );
  assertCondition(
    flowTemplate !== 'research-code-review' || rawAgents.researcher !== undefined,
    'project_roles_invalid: 使用 research-code-review 流程时必须配置 researcher 角色',
  );
  assertCondition(
    Object.keys(rawAgents).every((role) => (CHILD_ROLES as readonly string[]).includes(role)),
    'project_roles_invalid: agents 只支持 implementer、reviewer、researcher、tester 四种角色',
  );

  const agents: Partial<Record<ChildRole, AgentProfile>> = {};
  for (const [roleKey, agentRaw] of Object.entries(rawAgents)) {
    const role = roleKey as ChildRole;
    assertCondition(isPlainObject(agentRaw), `profile_model_required:${role}`);
    assertCondition(
      isNonEmptyText(agentRaw.provider, 300) &&
        isNonEmptyText(agentRaw.model, 300) &&
        isNonEmptyText(agentRaw.thinking, 300) &&
        isNonEmptyText(agentRaw.family, 300),
      `profile_model_required:${role}: provider、model、thinking、family 均不能为空`,
    );
    assertCondition(
      agentRaw.expectedResponseModel === undefined ||
        typeof agentRaw.expectedResponseModel === 'string',
      `profile_model_required:${role}: expectedResponseModel 只能填字符串或留空`,
    );
    const expected = agentRaw.expectedResponseModel?.trim();
    assertCondition(
      isKnownModelName(agentRaw.family) && (!expected || isKnownModelName(expected)),
      'profile_model_metadata_unknown: family 和 expectedResponseModel 不能填 unknown',
    );
    agents[role] = {
      provider: agentRaw.provider.trim(),
      model: agentRaw.model.trim(),
      thinking: agentRaw.thinking.trim(),
      family: agentRaw.family.trim().toLowerCase(),
      ...(expected ? { expectedResponseModel: expected } : {}),
    };
  }

  const policyRaw = raw.policy === undefined ? {} : raw.policy;
  assertCondition(isPlainObject(policyRaw), 'project_profile_invalid: policy 必须是对象');
  const cleanPolicy: Partial<ProjectPolicy> = {};
  if (policyRaw.requireCrossFamilyReview !== undefined) {
    assertCondition(
      typeof policyRaw.requireCrossFamilyReview === 'boolean',
      'project_profile_invalid: policy.requireCrossFamilyReview 必须是布尔值',
    );
    cleanPolicy.requireCrossFamilyReview = policyRaw.requireCrossFamilyReview;
  }
  if (policyRaw.maxReworks !== undefined) {
    assertCondition(
      typeof policyRaw.maxReworks === 'number' &&
        Number.isInteger(policyRaw.maxReworks) &&
        policyRaw.maxReworks >= 0 &&
        policyRaw.maxReworks <= 20,
      'project_profile_invalid: policy.maxReworks 必须是 0 到 20 之间的整数',
    );
    cleanPolicy.maxReworks = policyRaw.maxReworks;
  }
  if (policyRaw.contextTokens !== undefined) {
    assertCondition(
      typeof policyRaw.contextTokens === 'number' && policyRaw.contextTokens > 0,
      'project_profile_invalid: policy.contextTokens 必须是正数',
    );
    cleanPolicy.contextTokens = policyRaw.contextTokens;
  }
  if (policyRaw.toolChars !== undefined) {
    assertCondition(
      typeof policyRaw.toolChars === 'number' && policyRaw.toolChars >= 1000,
      'project_profile_invalid: policy.toolChars 不能小于 1000',
    );
    cleanPolicy.toolChars = policyRaw.toolChars;
  }
  if (policyRaw.runBudgetSeconds !== undefined) {
    assertCondition(
      typeof policyRaw.runBudgetSeconds === 'number' && policyRaw.runBudgetSeconds > 0,
      'project_profile_invalid: policy.runBudgetSeconds 必须是正数',
    );
    cleanPolicy.runBudgetSeconds = policyRaw.runBudgetSeconds;
  }
  if (policyRaw.verificationBaseline !== undefined) {
    cleanPolicy.verificationBaseline = parseVerificationBaseline(policyRaw.verificationBaseline);
  }
  if (policyRaw.delivery !== undefined) {
    cleanPolicy.delivery = parseDeliveryPolicy(policyRaw.delivery);
  }

  const implementerAgent = agents.implementer!;
  const reviewerAgent = agents.reviewer!;
  const requiresCrossFamily =
    cleanPolicy.requireCrossFamilyReview === true ||
    cleanPolicy.verificationBaseline?.reviewRequirement === 'cross_family_independent';
  if (requiresCrossFamily) {
    assertCondition(
      implementerAgent.family !== reviewerAgent.family &&
        (!implementerAgent.expectedResponseModel ||
          !reviewerAgent.expectedResponseModel ||
          implementerAgent.expectedResponseModel !== reviewerAgent.expectedResponseModel),
      'profile_requires_independent_models: 开启跨模型家族审查时，implementer 和 reviewer 不能使用同一个模型家族',
    );
  }

  return {
    flowTemplate,
    workspaceMode,
    allowedPaths,
    checks,
    constraints: constraintsRaw,
    artifactRetention,
    agents: agents as ProjectProfile['agents'],
    policy: cleanPolicy,
  };
}

export function mergeDefaultPolicy(partial?: Partial<ProjectPolicy>): ProjectPolicy {
  return {
    ...DEFAULT_POLICY,
    ...partial,
  };
}

export function getLatestCheckByName(
  attempts: readonly CheckAttemptRecord[],
): Record<string, CheckAttemptRecord> {
  const map: Record<string, CheckAttemptRecord> = {};
  for (const attempt of attempts) {
    const existing = map[attempt.checkName];
    if (!existing || attempt.startedAt >= existing.startedAt) {
      map[attempt.checkName] = attempt;
    }
  }
  return map;
}

export function summarizeChecks(
  source: Pick<TaskSnapshot, 'checks'> & {
    checkAttempts?: readonly CheckAttemptRecord[];
  },
): {
  status: 'skipped' | 'configured';
  names: string[];
  message: string;
} {
  const names = Object.keys(source.checks ?? {});
  if (names.length === 0) {
    return {
      status: 'skipped',
      names: [],
      message: '未配置固定检查命令（自动跳过）',
    };
  }
  const latest = getLatestCheckByName(source.checkAttempts ?? []);
  const passed = names.filter((name) => latest[name]?.status === 'passed').length;
  return {
    status: 'configured',
    names,
    message: `已配置 ${names.length} 项（${names.join('、')}），最近通过 ${passed}/${names.length}`,
  };
}
