import { fileURLToPath } from 'node:url';

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

import { checkToolAccess, validateRuntimeConfig } from '@agent-workbench/workflow';

import {
  computeEffectiveContextLimit,
  decideCacheWarmingAction,
  registerEventHooks,
} from './event-hooks.ts';
import { createExtensionRuntime } from './extension-state.ts';
import { createNotificationSync } from './notification-sync.ts';
import { createProjectSetup, registerProjectSetup } from './project-setup.ts';
import { createSessionBinding } from './session-binding.ts';
import { registerTaskActivation } from './task-activation.ts';
import { registerToolHooks } from './tool-hooks.ts';
import { compactToolResult } from './tool-results.ts';
import { promptForDecision } from './user-prompts.ts';
import { registerWorkflowCommands } from './workflow-commands.ts';
import { createWorkflowMenu, registerWorkflowMenu } from './workflow-menu.ts';
import { registerChildTools } from './workflow-tools-child.ts';
import { registerMainTools } from './workflow-tools-main.ts';
import { registerSharedTools } from './workflow-tools-shared.ts';

export const extensionPath = fileURLToPath(import.meta.url);
export {
  checkToolAccess,
  compactToolResult,
  computeEffectiveContextLimit,
  decideCacheWarmingAction,
  promptForDecision,
  validateRuntimeConfig,
};

export default function workflowExtension(pi: ExtensionAPI): void {
  const runtime = createExtensionRuntime(pi, extensionPath);
  pi.registerFlag?.('workflow-config', {
    description: '当前会话的工作流任务配置（JSON 字符串或配置文件路径）',
    type: 'string',
  });
  Object.assign(
    runtime.operations,
    createNotificationSync(runtime),
    createSessionBinding(runtime),
    createWorkflowMenu(runtime),
    createProjectSetup(runtime),
  );
  registerWorkflowMenu(runtime);
  registerProjectSetup(runtime);
  registerTaskActivation(runtime);
  registerWorkflowCommands(runtime);
  registerEventHooks(runtime);
  registerToolHooks(runtime);
  registerSharedTools(runtime);
  registerMainTools(runtime);
  registerChildTools(runtime);
}
