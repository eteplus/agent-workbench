import {
  assertCondition,
  computeTreeHash,
  finishActiveRun,
  formatErrorMessage,
  getTaskWorkingRoot,
  loadTask,
  type ChildRole,
  type RunTerminalStatus,
  type RunVerdict,
} from '@agent-workbench/workflow';

import type { ExtensionRuntime } from './extension-state.ts';
import { createTextResult, createToolSchema } from './tool-schema.ts';

export function registerChildTools(runtime: ExtensionRuntime): void {
  runtime.registerTool<{
    status: RunTerminalStatus;
    verdict: RunVerdict;
    reason: string;
  }>({
    workflowRoles: ['implementer', 'reviewer', 'researcher', 'tester'],
    name: 'workflow_finish',
    label: '提交本轮结果',
    description:
      '核对本轮报告并提交执行结果，同时释放写权限；implementer 结束时会自动保存允许范围内的本次改动记录。不会代替审查或用户批准。',
    parameters: createToolSchema({
      properties: {
        status: {
          anyOf: [
            { type: 'string', const: 'done' },
            { type: 'string', const: 'partial' },
            { type: 'string', const: 'blocked' },
            { type: 'string', const: 'failed' },
          ],
          description: '本轮状态：done、partial、blocked 或 failed。',
        },
        verdict: {
          anyOf: [
            { type: 'string', const: 'na' },
            { type: 'string', const: 'pass' },
            { type: 'string', const: 'rework' },
            { type: 'string', const: 'fail' },
            { type: 'string', const: 'human' },
          ],
          description: '非 reviewer 角色填 na；reviewer 角色填 pass、rework、fail 或 human。',
        },
        reason: { type: 'string', minLength: 1, description: '简要说明本轮结果与剩余风险。' },
      },
      required: ['status', 'verdict', 'reason'],
    }),
    async execute(_id, input, _signal, _update, context) {
      assertCondition(
        runtime.config && runtime.config.role !== 'main',
        'workflow_run_not_attached',
      );
      const activeContext = context ?? runtime.lastContext;
      assertCondition(activeContext, 'workflow_context_missing');
      const sessionFile = activeContext.sessionManager.getSessionFile();
      assertCondition(sessionFile, 'session_file_missing');

      try {
        const result = finishActiveRun({
          taskDir: runtime.config.taskDir,
          role: runtime.config.role as ChildRole,
          sessionId: runtime.getSessionId(activeContext),
          sessionFile,
          status: input.status,
          verdict: input.verdict,
          reason: input.reason,
        });
        return createTextResult(result);
      } catch (error) {
        const message = formatErrorMessage(error);
        if (/implementation_evidence|code_changed_during_review/.test(message)) {
          const task = loadTask(runtime.config.taskDir);
          const currentTree = computeTreeHash(getTaskWorkingRoot(task), task.base);
          const patchTree = task.diffArtifacts?.tree ?? 'none';
          throw new Error(
            `run_error=${message}; currentTree=${currentTree}; latestPatchTree=${patchTree}; 请重新调用 workflow_diff 核对当前代码，若无法确认则填 status=blocked、verdict=human`,
            { cause: error },
          );
        }
        throw error;
      }
    },
  });
}
