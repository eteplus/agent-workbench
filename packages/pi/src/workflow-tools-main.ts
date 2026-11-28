import {
  assertCondition,
  dispatchRole,
  expandTaskScope,
  finalizeDelivery,
  formatScopeDescription,
  getCurrentRunForRole,
  loadTask,
  nudgeRunningAgent,
  recordDecision,
  recordMainReview,
  saveCheckpoint,
  stopTask,
  type ChildRole,
  type DecisionStatus,
  type ReviewVerdict,
} from '@agent-workbench/workflow';

import type { ExtensionRuntime, PiContext } from './extension-state.ts';
import { createTextResult, createToolSchema } from './tool-schema.ts';
import { promptForDecision } from './user-prompts.ts';

function requireContext(runtime: ExtensionRuntime, context: PiContext | undefined): PiContext {
  const target = context ?? runtime.lastContext;
  assertCondition(target, 'workflow_context_missing');
  return target;
}

function formatDecisionHint(status: DecisionStatus): string {
  switch (status) {
    case 'confirmed':
      return '用户已确认该方案决定。';
    case 'answered':
      return '用户已自行作答（不代表批准原推荐）：请按 answer 调整方案后继续。';
    case 'rejected':
      return '用户否决了当前方案，该决定仍待决并阻塞派发与交付：请按理由重组方案后以同一 id 复问。';
    default:
      return '用户尚未作答，该决定仍待确认并阻塞派发与交付。';
  }
}

export function registerMainTools(runtime: ExtensionRuntime): void {
  runtime.registerTool<{ role: ChildRole }>({
    workflowRoles: ['main'],
    name: 'workflow_dispatch',
    label: '派发子代理',
    description:
      '自动创建本任务专用窗口并按项目配置派发 implementer / reviewer / researcher / tester；复审会复用原审查会话。成功后请简短告知用户并结束本次回复，不要继续调用工具。',
    parameters: createToolSchema({
      properties: {
        role: {
          anyOf: [
            { type: 'string', const: 'implementer' },
            { type: 'string', const: 'reviewer' },
            { type: 'string', const: 'researcher' },
            { type: 'string', const: 'tester' },
          ],
          description: '要派发的角色：implementer、reviewer、researcher 或 tester。',
        },
      },
      required: ['role'],
    }),
    async execute(_id, input, _signal, _update, context) {
      assertCondition(runtime.config?.role === 'main', 'main_role_required');
      const activeContext = requireContext(runtime, context);
      const result = await dispatchRole(runtime.operations.createDispatchContext(activeContext), {
        role: input.role,
      });
      return createTextResult(result);
    },
  });

  runtime.registerTool<{ reason: string }>({
    workflowRoles: ['main'],
    name: 'workflow_rework',
    label: '交回原实施会话返修',
    description:
      '审查结论为 rework 时，将问题交回原 implementer 会话修改并建立新轮次（reason 不超过 2000 字符；详细修复清单请写入 plan.md 或 implementer-contract.md）。',
    parameters: createToolSchema({
      properties: {
        reason: {
          type: 'string',
          minLength: 1,
          maxLength: 2000,
          description: '简要说明返修原因与修改要求（不超过 2000 字符）。',
        },
      },
      required: ['reason'],
    }),
    async execute(_id, input, _signal, _update, context) {
      assertCondition(runtime.config?.role === 'main', 'main_role_required');
      const activeContext = requireContext(runtime, context);
      const result = await dispatchRole(runtime.operations.createDispatchContext(activeContext), {
        role: 'implementer',
        rework: true,
        reason: input.reason,
      });
      return createTextResult(result);
    },
  });

  runtime.registerTool<{ reason: string }>({
    workflowRoles: ['main'],
    name: 'workflow_resume',
    label: '继续原实施会话',
    description:
      '实施中断、受阻或代码在审查前被改动时，让原 implementer 会话继续完成（reason 不超过 2000 字符；详细说明请写入 plan.md 或 implementer-contract.md）。',
    parameters: createToolSchema({
      properties: {
        reason: {
          type: 'string',
          minLength: 1,
          maxLength: 2000,
          description: '说明为什么需要继续原实施会话（不超过 2000 字符）。',
        },
      },
      required: ['reason'],
    }),
    async execute(_id, input, _signal, _update, context) {
      assertCondition(runtime.config?.role === 'main', 'main_role_required');
      const activeContext = requireContext(runtime, context);
      const result = await dispatchRole(runtime.operations.createDispatchContext(activeContext), {
        role: 'implementer',
        resume: true,
        reason: input.reason,
      });
      return createTextResult(result);
    },
  });

  runtime.registerTool<{ role: ChildRole; message: string; runId?: string }>({
    workflowRoles: ['main'],
    name: 'workflow_nudge',
    label: '提醒停滞的子代理',
    description: '子代理已经空闲但忘记调用 workflow_finish 时发送提醒，每轮最多 2 次。',
    parameters: createToolSchema({
      properties: {
        role: {
          anyOf: [
            { type: 'string', const: 'implementer' },
            { type: 'string', const: 'reviewer' },
            { type: 'string', const: 'researcher' },
            { type: 'string', const: 'tester' },
          ],
          description: '需要提醒的角色。',
        },
        message: { type: 'string', minLength: 1, description: '提醒内容。' },
        runId: {
          type: 'string',
          minLength: 1,
          description: '可选：同一只读角色并行运行多轮时，指定要提醒的 runId。',
        },
      },
      required: ['role', 'message'],
    }),
    async execute(_id, input, _signal, _update, context) {
      assertCondition(runtime.config?.role === 'main', 'main_role_required');
      const activeContext = requireContext(runtime, context);
      const result = await nudgeRunningAgent(
        runtime.operations.createDispatchContext(activeContext),
        input.role,
        input.message,
        input.runId,
      );
      return createTextResult(result);
    },
  });

  runtime.registerTool<{ paths: string[]; reason: string }>({
    workflowRoles: ['main'],
    name: 'workflow_scope',
    label: '请求扩大允许修改范围',
    description: '展示要新增的路径与原因，经你交互确认后合并进本次允许范围。',
    parameters: createToolSchema({
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          description:
            '仓库内相对文件路径或以 / 结尾的目录路径；[] 表示扩大到仓库内所有普通业务文件。',
        },
        reason: { type: 'string', minLength: 1, description: '说明扩大范围的原因。' },
      },
      required: ['paths', 'reason'],
    }),
    async execute(_id, input, _signal, _update, context) {
      const activeContext = requireContext(runtime, context);
      assertCondition(
        runtime.config?.role === 'main' && activeContext.hasUI,
        'human_confirmation_required',
      );
      const taskDir = runtime.config.taskDir;
      const mainSessionId = runtime.getSessionId(activeContext);
      const task = loadTask(taskDir);
      assertCondition(
        !task.runs.some((run) => run.status === 'running'),
        'finish_runs_before_scope_change',
      );
      const confirmed = await activeContext.ui.confirm(
        '确认扩大本次允许修改范围（不是代码批准）',
        JSON.stringify(
          {
            paths: input.paths,
            meaning: formatScopeDescription(input.paths),
            reason: input.reason,
          },
          null,
          2,
        ),
      );
      assertCondition(confirmed, 'user_declined');
      assertCondition(
        runtime.config?.role === 'main' &&
          runtime.config.taskDir === taskDir &&
          runtime.getSessionId(activeContext) === mainSessionId,
        'workflow_binding_changed',
      );
      const runId = getCurrentRunForRole(task, 'implementer')?.runId ?? `prepare:${task.id}`;
      const allowedPaths = expandTaskScope(taskDir, {
        paths: input.paths,
        runId,
        reference: `Pi 会话 ${mainSessionId} 通过 workflow_scope 确认扩大范围`,
        expectedRevision: task.revision,
      });
      return createTextResult({ status: 'scope_confirmed', allowedPaths });
    },
  });

  runtime.registerTool<{
    id: string;
    question: string;
    recommendation?: string;
    options?: string[];
    recommendedOption?: string;
  }>({
    workflowRoles: ['main'],
    name: 'workflow_decision',
    label: '请求确认方案决定',
    description:
      '遇到阻塞实施的实质方案问题时，向用户弹窗确认并记录决定。多选一的问题用 options 给出 2-8 个候选并可用 recommendedOption 标注推荐项；answered 表示用户已自行作答（按 answer 调整方案，不代表批准原推荐），rejected 表示用户否决且决定仍待决（按理由重组方案后以同一 id 复问）；proposed/rejected 期间派发与交付会被阻塞，不得就同一问题原样重弹。',
    parameters: createToolSchema({
      properties: {
        id: {
          type: 'string',
          description: '决定的稳定标识（1-60 个字母、数字、下划线或短横线）。',
        },
        question: { type: 'string', minLength: 1, description: '需要用户拍板的问题。' },
        recommendation: { type: 'string', description: '你的建议方案与理由（可选）。' },
        options: {
          type: 'array',
          items: { type: 'string', minLength: 1, maxLength: 200 },
          minItems: 2,
          maxItems: 8,
          description:
            '多选一问题的候选选项（2-8 个）；传入后由用户选项拍板，末尾自动附带「其他（自由输入）」。',
        },
        recommendedOption: {
          type: 'string',
          description: 'options 中的推荐项（可选），展示时置顶并标注「（推荐）」。',
        },
      },
      required: ['id', 'question'],
    }),
    async execute(_id, input, _signal, _update, context) {
      const activeContext = requireContext(runtime, context);
      assertCondition(runtime.config?.role === 'main', 'main_role_required');
      const taskDir = runtime.config.taskDir;
      const mainSessionId = runtime.getSessionId(activeContext);
      const outcome = await promptForDecision({
        dialog: { hasUI: activeContext.hasUI, ui: activeContext.ui },
        id: input.id,
        question: input.question,
        recommendation: input.recommendation,
        options: input.options,
        recommendedOption: input.recommendedOption,
      });
      assertCondition(
        runtime.config?.role === 'main' &&
          runtime.config.taskDir === taskDir &&
          runtime.getSessionId(activeContext) === mainSessionId,
        'workflow_binding_changed',
      );
      const record = recordDecision({
        taskDir,
        mainSessionId,
        id: input.id,
        question: input.question,
        recommendation: input.recommendation,
        options: input.options,
        recommendedOption: input.recommendedOption,
        status: outcome.status,
        answer: outcome.answer,
        answerKind: outcome.answerKind,
      });
      return createTextResult({ ...record, hint: formatDecisionHint(record.status) });
    },
  });

  runtime.registerTool<{ summary: Record<string, unknown> }>({
    workflowRoles: ['main'],
    name: 'workflow_checkpoint',
    label: '保存恢复检查点',
    description: '记录当前目标、限制、已决定事项、待办、检查情况和风险，方便压缩或交接会话。',
    parameters: createToolSchema({
      properties: {
        summary: {
          type: 'object',
          additionalProperties: false,
          properties: {
            goal: {
              type: 'string',
              description: '任务目标（可选；省略或留空时自动填入当前任务目标）。',
            },
            constraints: {
              type: 'array',
              items: { type: 'string' },
              description: '当前必须遵守的限制条件列表。',
            },
            decisions: {
              type: 'array',
              items: { type: 'string' },
              description: '已拍板或用户已确认的方案决定列表。',
            },
            unresolved: {
              type: 'array',
              items: { type: 'string' },
              description: '待处理事项或未决问题列表。',
            },
            checks: {
              type: 'array',
              items: { type: 'string' },
              description: '已执行或待执行的验证检查列表。',
            },
            risks: {
              type: 'array',
              items: { type: 'string' },
              description: '当前已知风险列表。',
            },
            evidence: {
              type: 'array',
              items: { type: 'string' },
              description: '关键产物、报告或证据路径列表。',
            },
            review: {
              type: 'string',
              description: '当前审查状态或结论摘要。',
            },
          },
          required: [
            'constraints',
            'decisions',
            'unresolved',
            'checks',
            'risks',
            'evidence',
            'review',
          ],
          description: '检查点摘要对象。',
        },
      },
      required: ['summary'],
    }),
    async execute(_id, input) {
      assertCondition(runtime.config?.role === 'main', 'main_role_required');
      return createTextResult(saveCheckpoint(runtime.config.taskDir, input.summary));
    },
  });

  runtime.registerTool<{ verdict: ReviewVerdict; reason: string }>({
    workflowRoles: ['main'],
    name: 'workflow_main_review',
    label: '记录主会话审查结论',
    description:
      '小改动且未开启跨家族独立审查时，先调用 workflow_diff 查看当前改动，再记录主会话审查结论。',
    parameters: createToolSchema({
      properties: {
        verdict: {
          anyOf: [
            { type: 'string', const: 'pass' },
            { type: 'string', const: 'rework' },
            { type: 'string', const: 'fail' },
            { type: 'string', const: 'human' },
          ],
          description: '审查结论：pass、rework、fail 或 human。',
        },
        reason: { type: 'string', minLength: 1, description: '简述审查依据与发现的问题。' },
      },
      required: ['verdict', 'reason'],
    }),
    async execute(_id, input, _signal, _update, context) {
      const activeContext = requireContext(runtime, context);
      assertCondition(runtime.config?.role === 'main', 'main_role_required');
      const record = recordMainReview({
        taskDir: runtime.config.taskDir,
        mainSessionId: runtime.getSessionId(activeContext),
        verdict: input.verdict,
        reason: input.reason,
      });
      return createTextResult(record);
    },
  });

  runtime.registerTool<Record<string, never>>({
    workflowRoles: ['main'],
    name: 'workflow_finalize',
    label: '检查并交付任务',
    description:
      '执行交付前技术检查并按项目 delivery 策略交付（local_only / git_commit / git_push）；尚未取得要求的用户批准时返回 awaiting_user；推送失败时保留本地提交并返回 push_failed，可再次调用重新推送（不会重复提交）。',
    parameters: createToolSchema({ properties: {} }),
    async execute(_id, _input, _signal, _update, context) {
      const activeContext = requireContext(runtime, context);
      assertCondition(runtime.config?.role === 'main', 'main_role_required');
      const result = await finalizeDelivery(
        runtime.operations.createDispatchContext(activeContext),
      );
      return createTextResult(result);
    },
  });

  runtime.registerTool<{ status: 'blocked' | 'failed' | 'cancelled'; reason: string }>({
    workflowRoles: ['main'],
    name: 'workflow_stop',
    label: '终止当前任务',
    description: '将当前任务标记为 blocked / failed / cancelled，并回收子窗口和中间产物。',
    parameters: createToolSchema({
      properties: {
        status: {
          anyOf: [
            { type: 'string', const: 'blocked' },
            { type: 'string', const: 'failed' },
            { type: 'string', const: 'cancelled' },
          ],
          description: '停止状态：blocked、failed 或 cancelled。',
        },
        reason: { type: 'string', minLength: 1, description: '停止原因。' },
      },
      required: ['status', 'reason'],
    }),
    async execute(_id, input, _signal, _update, context) {
      const activeContext = requireContext(runtime, context);
      assertCondition(runtime.config?.role === 'main', 'main_role_required');
      const result = await stopTask({
        ...runtime.operations.createDispatchContext(activeContext),
        status: input.status,
        reason: input.reason,
      });
      return createTextResult(result);
    },
  });
}
