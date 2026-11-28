import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { hashBytes, loadTask } from '@agent-workbench/workflow';

import type { TextToolResult } from './tool-schema.ts';

const COMMAND_LIKE_TOOLS = new Set(['bash', 'powershell', 'workflow_check']);

export type ToolResultEventLike = {
  toolCallId: string;
  toolName?: string;
  parentToolCallId?: string;
  isError?: boolean;
  content?: { type: string; text?: string }[];
  details?: unknown;
  structuredContent?: unknown;
};

export function compactToolResult(
  event: ToolResultEventLike,
  taskDir: string,
  io = { mkdirSync, writeFileSync },
): TextToolResult | undefined {
  if (event.parentToolCallId) {
    return undefined;
  }
  try {
    const task = loadTask(taskDir);
    const baseBudget = task.policy.toolChars;
    const isStructuredWorkflowTool =
      typeof event.toolName === 'string' &&
      event.toolName.startsWith('workflow_') &&
      !COMMAND_LIKE_TOOLS.has(event.toolName) &&
      !event.isError;
    const budget = isStructuredWorkflowTool ? baseBudget * 2 : baseBudget;
    const fullText = (event.content ?? [])
      .filter(
        (item): item is { type: 'text'; text: string } =>
          item.type === 'text' && typeof item.text === 'string',
      )
      .map((item) => item.text)
      .join('\n');
    if (fullText.length <= budget) {
      return undefined;
    }

    const directory = resolve(task.taskDir, 'evidence/tool-results');
    io.mkdirSync(directory, { recursive: true });
    const filePath = resolve(directory, `${hashBytes(event.toolCallId)}.log`);
    io.writeFileSync(filePath, fullText, { mode: 0o600 });

    const lines = fullText.split('\n');
    const extractFailures =
      Boolean(event.isError) ||
      (typeof event.toolName === 'string' && COMMAND_LIKE_TOOLS.has(event.toolName));
    const failures = extractFailures
      ? lines
          .map((line, index) => ({ line, index }))
          .filter(({ line }) => /fail|error|assert|not ok|exception/i.test(line))
          .slice(0, 8)
          .map(({ line, index }) => `L${index + 1}: ${line.slice(0, 300)}`)
          .join('\n')
      : '';

    const bytes = Buffer.byteLength(fullText);
    const headBudget = Math.floor(budget * 0.35);
    const tailBudget = Math.floor(budget * 0.35);
    const head = fullText.slice(0, headBudget);
    const tail = tailBudget > 0 ? fullText.slice(-tailBudget) : '';
    const headLines = head ? head.split('\n').length : 0;
    const tailLines = tail ? tail.split('\n').length : 0;
    const tailStart = Math.max(headLines + 1, lines.length - tailLines + 1);
    const isFewLongLines = lines.length <= 10 || headLines + tailLines >= lines.length;

    const summary = [
      `isError=${Boolean(event.isError)}; 原文 ${fullText.length} 字符 / ${bytes} 字节 / ${lines.length} 行；完整输出已存至 ${filePath}`,
      ...(extractFailures ? [failures ? `失败相关行：\n${failures}` : '失败相关行：未匹配到'] : []),
      ...(isFewLongLines
        ? [
            `--- 开头（前 ${head.length} 字符）---`,
            head,
            `--- 中间省略（约第 ${head.length + 1}-${Math.max(head.length + 1, fullText.length - tail.length)} 字符），完整文件：${filePath} ---`,
            `--- 结尾（后 ${tail.length} 字符）---`,
            tail,
          ]
        : [
            `--- 开头（第 1-${Math.max(1, headLines)} 行）---`,
            head,
            `--- 中间省略（约第 ${headLines + 1}-${Math.max(headLines + 1, tailStart - 1)} 行）；可用 read(path="${filePath}", offset=${headLines + 1}, limit=200) 补读 ---`,
            `--- 结尾（第 ${tailStart}-${lines.length} 行）---`,
            tail,
          ]),
    ].join('\n');

    return {
      content: [{ type: 'text', text: summary }],
      details: {
        evidence: filePath,
        evidenceSaved: true,
        chars: fullText.length,
        bytes,
        lines: lines.length,
        truncated: true,
      },
      structuredContent: undefined,
      isError: event.isError,
    };
  } catch (error) {
    const rawCode = (error as NodeJS.ErrnoException | undefined)?.code;
    const code =
      typeof rawCode === 'string' && /^[A-Z0-9_]{1,40}$/.test(rawCode) ? rawCode : 'unknown';
    return {
      content: [
        {
          type: 'text',
          text: `工具完整输出保存失败（error=${code}），原文未直接回传，请排查磁盘权限后重试。`,
        },
      ],
      details: { evidenceSaved: false, errorCode: code },
      structuredContent: undefined,
      isError: true,
    };
  }
}
