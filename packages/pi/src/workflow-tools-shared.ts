import { randomUUID } from 'node:crypto';

import {
  assertCondition,
  generateTaskDiff,
  getRepoStatus,
  readInitialSnapshot,
  runTaskCheck,
} from '@agent-workbench/workflow';

import type { ExtensionRuntime } from './extension-state.ts';
import { createTextResult, createToolSchema } from './tool-schema.ts';

export function registerSharedTools(runtime: ExtensionRuntime): void {
  runtime.registerTool<Record<string, never>>({
    workflowRoles: ['main', 'implementer', 'reviewer', 'researcher', 'tester'],
    name: 'workflow_repo_status',
    label: '查看仓库状态',
    description: '返回当前 HEAD、分支以及允许范围内的暂存、未暂存和未跟踪文件。',
    parameters: createToolSchema({ properties: {} }),
    async execute() {
      assertCondition(runtime.config, 'workflow_not_attached');
      return createTextResult(getRepoStatus(runtime.config.taskDir));
    },
  });

  runtime.registerTool<{ path: string; offset?: number; limit?: number }>({
    workflowRoles: ['main', 'implementer', 'reviewer', 'researcher', 'tester'],
    name: 'workflow_initial_read',
    label: '读取任务初始源码',
    description:
      '读取任务开始确认范围时的工作区文件快照（包含任务前已有修改），path 填仓库内相对路径。',
    parameters: createToolSchema({
      properties: {
        path: { type: 'string', description: '允许范围内的仓库相对文件路径。' },
        offset: { type: 'integer', minimum: 1, description: '起始行号，默认 1。' },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: '最多返回行数，默认 80。',
        },
      },
      required: ['path'],
    }),
    async execute(_id, input) {
      assertCondition(runtime.config, 'workflow_not_attached');
      return createTextResult(readInitialSnapshot(runtime.config.taskDir, input));
    },
  });

  runtime.registerTool<Record<string, never>>({
    workflowRoles: ['main', 'implementer', 'reviewer', 'researcher', 'tester'],
    name: 'workflow_diff',
    label: '生成本次任务的代码改动补丁',
    description:
      '对比当前代码与任务开始时的初始工作区快照，排除任务开始前已有的本地改动，并写出补丁文件。',
    parameters: createToolSchema({ properties: {} }),
    async execute(_id, _input, _signal, _update, context) {
      assertCondition(runtime.config, 'workflow_not_attached');
      const activeContext = context ?? runtime.lastContext;
      const actor = activeContext
        ? { role: runtime.config.role, sessionId: runtime.getSessionId(activeContext) }
        : undefined;
      return createTextResult(generateTaskDiff(runtime.config.taskDir, actor));
    },
  });

  runtime.registerTool<{ name?: string }>({
    workflowRoles: ['main', 'implementer', 'tester'],
    name: 'workflow_check',
    label: '运行项目固定检查',
    description: '运行项目配置中登记的固定检查命令并记录日志和代码版本；未配置时返回 skipped。',
    parameters: createToolSchema({
      properties: {
        name: { type: 'string', description: '项目配置 checks 中的检查名称；未配置检查时可省略。' },
      },
    }),
    async execute(_id, input, signal) {
      assertCondition(runtime.config, 'workflow_not_attached');
      const executionId = randomUUID();
      const taskDir = runtime.config.taskDir;
      const controller = new AbortController();
      function onAbort() {
        controller.abort();
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        controller.abort();
      }
      const promise = runTaskCheck(taskDir, input.name, controller.signal);
      runtime.activeChecks.set(executionId, { controller, promise });
      try {
        const result = await promise;
        return createTextResult(result, result.status === 'failed');
      } finally {
        signal?.removeEventListener('abort', onAbort);
        runtime.activeChecks.delete(executionId);
      }
    },
  });
}
