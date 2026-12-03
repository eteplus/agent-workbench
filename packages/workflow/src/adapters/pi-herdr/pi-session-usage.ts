import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

import { getCurrentTimestamp } from '#base/clock';
import { assertCondition } from '#base/errors';
import { writeFileAtomically } from '#base/fs';
import { isPlainObject } from '#base/guards';
import type { SessionInterval } from '#base/types';
import { loadTask } from '#store/sqlite-store';

import type { AssistantMessageLike } from './provider-request-observer.ts';

export type SessionLogEntry = {
  type?: string;
  customType?: string;
  data?: Record<string, unknown>;
  id?: string;
  timestamp?: string;
  thinkingLevel?: string;
  model?: string;
  provider?: string;
  kind?: string;
  usage?: Record<string, unknown>;
  message?: AssistantMessageLike & {
    toolName?: string;
    nestedCalls?: unknown;
  };
};

export type UsageRow = {
  session?: string;
  entryType: string;
  operation: string;
  requestId: string;
  timestamp: string | null;
  role: string;
  phase: string;
  model: string;
  provider: string;
  actualModel: string | null;
  actualModelSource: 'assistant.responseModel' | 'unknown';
  input: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  output: number | null;
  observedCostUsd: number | null;
  completeness: 'complete' | 'incomplete';
};

export function parseUsageRows(
  text: string,
  meta: { role?: string; phase?: string } = {},
): { rows: UsageRow[]; malformed: number } {
  const rows: UsageRow[] = [];
  let malformed = 0;
  const lines = text.split('\n');

  for (let index = 0; index < lines.length; index++) {
    if (!lines[index]) {
      continue;
    }
    let event: SessionLogEntry;
    try {
      const parsed: unknown = JSON.parse(lines[index]);
      if (!isPlainObject(parsed)) {
        malformed += 1;
        continue;
      }
      event = parsed as SessionLogEntry;
    } catch {
      malformed += 1;
      continue;
    }
    const auxiliary =
      event.type === 'usage' || event.type === 'compaction' || event.type === 'branch_summary';
    const message = auxiliary
      ? {
          role: 'assistant',
          model: event.model,
          provider: event.provider,
          usage: event.usage,
        }
      : event.message;
    const isToolUsage =
      event.type === 'message' &&
      message?.role === 'toolResult' &&
      (message.usage !== undefined || message.nestedCalls !== undefined);
    if (
      (!auxiliary && event.type !== 'message') ||
      (!isToolUsage && message?.role !== 'assistant')
    ) {
      continue;
    }
    const usage = isPlainObject(message?.usage) ? message.usage : {};
    function readToken(key: string): number | null {
      const value = usage[key];
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
    }
    const costObject = isPlainObject(usage.cost) ? usage.cost : {};
    const totalCost = costObject.total;
    const knownCost =
      typeof totalCost === 'number' && Number.isFinite(totalCost) && totalCost > 0
        ? totalCost
        : null;
    const model = typeof message?.model === 'string' && message.model ? message.model : 'unknown';
    const input = readToken('input');
    const cacheRead = readToken('cacheRead');
    const cacheWrite = readToken('cacheWrite');
    const output = readToken('output');
    const tokenList = [input, cacheRead, cacheWrite, output];
    const complete =
      model !== 'unknown' &&
      tokenList.every((value) => value !== null) &&
      tokenList.some((value) => (value ?? 0) > 0) &&
      knownCost !== null;
    const actualModel =
      typeof message?.responseModel === 'string' && message.responseModel.trim()
        ? message.responseModel.trim()
        : null;

    rows.push({
      entryType: event.type ?? 'unknown',
      operation: (() => {
        if (isToolUsage) {
          return 'tool_usage';
        }
        if (auxiliary) {
          return event.kind ?? event.type ?? 'usage';
        }
        return 'assistant';
      })(),
      requestId: event.id ?? `line-${index + 1}`,
      timestamp: event.timestamp ?? null,
      role: meta.role ?? 'unknown',
      phase: meta.phase ?? 'unknown',
      model,
      provider: typeof message?.provider === 'string' ? message.provider : 'unknown',
      actualModel,
      actualModelSource: actualModel ? 'assistant.responseModel' : 'unknown',
      input,
      cacheRead,
      cacheWrite,
      output,
      observedCostUsd: knownCost,
      completeness: complete ? 'complete' : 'incomplete',
    });
  }
  return { rows, malformed };
}

export type SessionUsageManifestItem = {
  session: string;
  role?: string;
  phase?: string;
  startBytes?: number;
  intervals?: SessionInterval[];
};

export type UsageSummary = {
  requests: number;
  completeRequests: number;
  incompleteRequests: number;
  knownCostRequests: number;
  responseModelKnownRecords: number;
  malformedLines: number;
  observedCostUsd: number;
  costMeaning: string;
  generatedAt: string;
  rows: UsageRow[];
};

export function summarizeSessionUsage(
  manifest: readonly SessionUsageManifestItem[],
  baseDir: string,
): UsageSummary {
  assertCondition(manifest.length > 0, 'manifest_requires_sessions');
  const seen = new Set<string>();
  const rows: UsageRow[] = [];
  let malformed = 0;

  for (const item of manifest) {
    const sessionPath = realpathSync(resolve(baseDir, item.session));
    assertCondition(!seen.has(sessionPath), 'duplicate_session');
    seen.add(sessionPath);
    const source = readFileSync(sessionPath);
    const startBytes = item.startBytes ?? 0;
    assertCondition(
      Number.isInteger(startBytes) &&
        startBytes >= 0 &&
        startBytes <= source.length &&
        (startBytes === 0 || source[startBytes - 1] === 10),
      'invalid_session_start_boundary',
    );
    const intervals =
      item.intervals && item.intervals.length > 0 ? item.intervals : [{ startBytes }];
    let cursor = 0;
    const chunks: string[] = [];
    for (let index = 0; index < intervals.length; index++) {
      const range = intervals[index];
      const start = range.startBytes;
      const end = range.endBytes ?? source.length;
      assertCondition(
        Number.isInteger(start) &&
          Number.isInteger(end) &&
          start >= cursor &&
          end >= start &&
          end <= source.length &&
          (start === 0 || source[start - 1] === 10) &&
          (end === 0 || source[end - 1] === 10) &&
          (range.endBytes !== undefined || index === intervals.length - 1),
        'invalid_session_interval_boundary',
      );
      cursor = end;
      chunks.push(source.subarray(start, end).toString('utf8'));
    }
    const parsed = parseUsageRows(chunks.join(''), item);
    malformed += parsed.malformed;
    rows.push(...parsed.rows.map((row) => ({ ...row, session: sessionPath })));
  }

  return {
    requests: rows.length,
    completeRequests: rows.filter((row) => row.completeness === 'complete').length,
    incompleteRequests: rows.filter((row) => row.completeness !== 'complete').length,
    knownCostRequests: rows.filter((row) => row.observedCostUsd !== null).length,
    responseModelKnownRecords: rows.filter((row) => row.actualModel !== null).length,
    malformedLines: malformed,
    observedCostUsd: rows.reduce((sum, row) => sum + (row.observedCostUsd ?? 0), 0),
    costMeaning: '基于会话日志里已有记录汇总的估算费用，仅供参考，缺失项不算免费',
    generatedAt: getCurrentTimestamp(),
    rows,
  };
}

export function writeUsageSnapshot(taskDir: string): UsageSummary | null {
  const task = loadTask(taskDir);
  const manifest: SessionUsageManifestItem[] = task.sessions
    .filter((item): item is typeof item & { sessionFile: string } =>
      Boolean(item.sessionFile && existsSync(item.sessionFile)),
    )
    .map((item) => ({
      session: item.sessionFile,
      role: item.role,
      phase: item.phase,
      startBytes: item.startBytes,
      intervals: item.intervals,
    }));
  if (manifest.length === 0) {
    return null;
  }
  const summary = summarizeSessionUsage(manifest, task.taskDir);
  writeFileAtomically(
    resolve(task.taskDir, 'evidence/usage-snapshot.json'),
    `${JSON.stringify(summary, null, 2)}\n`,
    0o600,
  );
  return summary;
}
