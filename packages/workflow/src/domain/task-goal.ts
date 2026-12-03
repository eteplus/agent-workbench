import { assertWorkflow } from '#base/errors';

export const MAX_TASK_GOAL_LENGTH = 50_000;

export function parseTaskGoal(value: unknown): string {
  const normalized = typeof value === 'string' ? value.trim() : '';
  assertWorkflow(normalized.length > 0, 'goal_required', '任务目标不能为空');
  assertWorkflow(
    normalized.length <= MAX_TASK_GOAL_LENGTH,
    'goal_too_long',
    `任务目标过长（当前 ${normalized.length} 字符，上限 ${MAX_TASK_GOAL_LENGTH} 字符），请精简后重试，或把详细需求写入仓库文件并在目标中引用路径`,
    { length: normalized.length, maxLength: MAX_TASK_GOAL_LENGTH },
  );
  return normalized;
}

export function formatTaskTitle(goal: string, maxLength = 42): string {
  const singleLine = goal.replace(/\s+/g, ' ').trim();
  return singleLine.length > maxLength ? `${singleLine.slice(0, maxLength - 1)}…` : singleLine;
}

export function formatTaskGoalPreview(
  goal: string,
  options: { maxLength?: number; maxLines?: number } = {},
): string {
  const maxLength = options.maxLength ?? 240;
  const maxLines = options.maxLines ?? 4;
  const normalized = goal.replace(/\r\n/g, '\n').trim();
  const lines = normalized.split('\n');
  if (normalized.length <= maxLength && lines.length <= maxLines) {
    return normalized;
  }

  let preview = lines.slice(0, maxLines).join('\n');
  if (preview.length > maxLength) {
    preview = preview.slice(0, Math.max(1, maxLength - 1)).trimEnd();
  }
  return `${preview}…\n（共 ${normalized.length} 字符，${lines.length} 行；完整内容见任务 plan.md）`;
}
