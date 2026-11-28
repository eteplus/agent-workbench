import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from 'node:fs';
import { resolve } from 'node:path';

import { getCurrentTimestamp } from '#base/clock';
import { hashBytes, hashJson } from '#base/crypto';
import { assertCondition } from '#base/errors';
import { writeFileAtomically } from '#base/fs';
import { isPlainObject } from '#base/guards';
import type { BaselineItem, BaselineManifest, EvidenceFileState, TaskSnapshot } from '#base/types';
import { getActiveCheckAttempt, isDispatchPending } from '#domain/gates';
import { readCurrentFileState } from '#domain/implementation-evidence';
import {
  getTaskWorkingRoot,
  isPathInScope,
  isRepoRelativePath,
  isValidAllowedPaths,
} from '#domain/paths';
import { computeTreeHash, readGitBlobAtCommit, runGit, splitNullSeparatedPaths } from '#git/client';
import type {
  WorkspaceBaselineFileReadResult,
  WorkspaceDiffPathEntry,
  WorkspaceDiffResult,
  WorkspacePort,
} from '#ports/workspace';
import { loadTask, updateTaskInTransaction } from '#store/sqlite-store';

const MAX_INITIAL_READ_BYTES = 8 * 1024 * 1024;
const MAX_LINE_CHARS = 2000;
const MAX_TOTAL_CHARS = 32_000;

export type TaskDiffPathEntry = WorkspaceDiffPathEntry;
export type TaskDiffResult = WorkspaceDiffResult;

export function getBaselineDir(taskDir: string): string {
  return resolve(taskDir, 'evidence/baseline');
}

export function getBaselineBlobPath(
  taskDir: string,
  relativePath: string,
  contentSha256: string,
): string {
  const key = hashBytes(`${relativePath}\0${contentSha256}`);
  return resolve(getBaselineDir(taskDir), 'files', `${key}.blob`);
}

function listScopedDirtyAndUntrackedPaths(
  repo: string,
  base: string,
  allowedPaths: readonly string[],
  extra: readonly string[] = [],
): string[] {
  const candidates = new Set<string>([
    ...splitNullSeparatedPaths(
      runGit(repo, ['diff', '--name-only', '--no-renames', '-z', base, '--', ...allowedPaths]),
    ),
    ...splitNullSeparatedPaths(
      runGit(repo, [
        'diff',
        '--cached',
        '--name-only',
        '--no-renames',
        '-z',
        base,
        '--',
        ...allowedPaths,
      ]),
    ),
    ...splitNullSeparatedPaths(
      runGit(repo, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...allowedPaths]),
    ),
    ...extra,
  ]);
  return [...candidates]
    .filter(
      (relativePath) =>
        isRepoRelativePath(relativePath) && isPathInScope(allowedPaths, relativePath),
    )
    .sort();
}

function saveMaterialFile(params: {
  repo: string;
  relativePath: string;
  targetDir: string;
  base?: string;
  immutableTaskDir?: string;
}): BaselineItem {
  let bytes: Buffer;
  let mode: number;
  let kind: 'file' | 'link';

  if (params.base) {
    const blob = readGitBlobAtCommit(params.repo, params.base, params.relativePath);
    if (!blob) {
      return { kind: 'absent', path: '/dev/null' };
    }
    bytes = blob.bytes;
    mode = blob.mode;
    kind = blob.kind;
  } else {
    const source = resolve(params.repo, params.relativePath);
    const info = lstatSync(source, { throwIfNoEntry: false });
    if (!info) {
      return { kind: 'absent', path: '/dev/null' };
    }
    assertCondition(
      info.isFile() || info.isSymbolicLink(),
      `diff_unsupported_file_type:${params.relativePath}`,
    );
    kind = info.isSymbolicLink() ? 'link' : 'file';
    mode = info.mode & 0o777;
    bytes = info.isSymbolicLink() ? Buffer.from(readlinkSync(source)) : readFileSync(source);
  }

  const sha256 = hashBytes(bytes);
  const target = params.immutableTaskDir
    ? getBaselineBlobPath(params.immutableTaskDir, params.relativePath, sha256)
    : resolve(params.targetDir, `${hashBytes(params.relativePath)}.blob`);

  if (params.immutableTaskDir && existsSync(target)) {
    assertCondition(hashBytes(readFileSync(target)) === sha256, 'baseline_content_changed');
  } else {
    writeFileAtomically(target, bytes, 0o600);
  }
  chmodSync(target, 0o600);
  return { kind, mode, sha256, path: target };
}

export function validateBaseline(
  task: TaskSnapshot,
  options: { requireBlobs?: boolean } = {},
): BaselineManifest {
  const baseline = task.baseline;
  assertCondition(baseline !== null, 'task_baseline_missing');
  assertCondition(existsSync(baseline.manifestPath), 'baseline_manifest_missing');
  const bytes = readFileSync(baseline.manifestPath);
  assertCondition(hashBytes(bytes) === baseline.digest, 'baseline_manifest_changed');
  const manifest = JSON.parse(bytes.toString('utf8')) as BaselineManifest;
  assertCondition(
    manifest.taskId === task.id && manifest.base === task.base && isPlainObject(manifest.paths),
    'baseline_binding_invalid',
  );

  // compact 模式清理删掉基线文件块后，只校验清单本身，保证留存的最终补丁依然可读。
  const needBlobs = options.requireBlobs ?? !task.artifactCleanup?.completedAt;
  if (needBlobs) {
    for (const [relativePath, item] of Object.entries(manifest.paths)) {
      if (item.kind === 'absent') {
        continue;
      }
      assertCondition(
        typeof item.sha256 === 'string' &&
          typeof item.path === 'string' &&
          existsSync(item.path) &&
          hashBytes(readFileSync(item.path)) === item.sha256,
        `baseline_blob_invalid:${relativePath}`,
      );
    }
  }
  return manifest;
}

export function initializeBaseline(taskDir: string): BaselineManifest {
  const task = loadTask(taskDir);
  if (task.baseline) {
    return validateBaseline(task);
  }
  const workingRoot = getTaskWorkingRoot(task);
  const dir = getBaselineDir(task.taskDir);
  mkdirSync(resolve(dir, 'files'), { recursive: true, mode: 0o700 });
  const paths: Record<string, BaselineItem> = Object.create(null) as Record<string, BaselineItem>;
  for (const relativePath of listScopedDirtyAndUntrackedPaths(
    workingRoot,
    task.base,
    task.allowedPaths,
  )) {
    paths[relativePath] = saveMaterialFile({
      repo: workingRoot,
      relativePath,
      targetDir: resolve(dir, 'files'),
      immutableTaskDir: task.taskDir,
    });
  }
  const manifest: BaselineManifest = {
    taskId: task.id,
    repo: workingRoot,
    base: task.base,
    tree: computeTreeHash(workingRoot, task.base),
    scopes: [...task.allowedPaths],
    repoWide: task.allowedPaths.length === 0,
    indexEntries: runGit(workingRoot, ['ls-files', '--stage', '-z']).toString('utf8'),
    status: runGit(workingRoot, [
      '--no-optional-locks',
      'status',
      '--porcelain=v1',
      '-z',
      '-uall',
    ]).toString('utf8'),
    paths,
  };
  const jsonText = `${JSON.stringify(manifest, null, 2)}\n`;
  const digest = hashBytes(Buffer.from(jsonText, 'utf8'));
  const manifestPath = resolve(dir, `manifest-${digest}.json`);
  writeFileAtomically(manifestPath, jsonText, 0o600);
  updateTaskInTransaction(task.taskDir, (draft) => {
    draft.baseline = { digest, manifestPath };
  });
  return manifest;
}

function readBaseFileMetadata(repo: string, base: string, relativePath: string): EvidenceFileState {
  const blob = readGitBlobAtCommit(repo, base, relativePath);
  if (!blob) {
    return { kind: 'absent' };
  }
  return {
    kind: blob.kind,
    mode: blob.mode,
    sha256: hashBytes(blob.bytes),
  };
}

function unquoteGitPath(rawPath: string): string {
  if (rawPath.startsWith('"') && rawPath.endsWith('"')) {
    return JSON.parse(rawPath) as string;
  }
  return rawPath;
}

function extractDiffHeaderPath(section: string): string | null {
  const firstLine = section.split('\n', 1)[0] ?? '';
  if (!firstLine.startsWith('diff --git ')) {
    return null;
  }
  const rest = firstLine.slice('diff --git '.length);
  if (rest.startsWith('"a/')) {
    const endQuote = rest.indexOf('" "b/', 3);
    if (endQuote > 0) {
      return unquoteGitPath(`"${rest.slice(3, endQuote)}"`);
    }
  }
  const markerIndex = rest.indexOf(' b/');
  if (markerIndex > 2 && rest.startsWith('a/')) {
    return rest.slice(2, markerIndex);
  }
  return null;
}

function computeTrackedBulkDiffs(
  repo: string,
  base: string,
  trackedPaths: readonly string[],
): Map<string, string> {
  const result = new Map<string, string>();
  if (trackedPaths.length === 0) {
    return result;
  }
  // 单次 git diff 批处理代替逐文件拷贝和循环 spawnSync。
  const rawOutput = runGit(repo, [
    'diff',
    '--binary',
    '--no-renames',
    '--no-ext-diff',
    base,
    '--',
    ...trackedPaths,
  ]).toString('utf8');
  if (!rawOutput.trim()) {
    return result;
  }
  const chunks = rawOutput.split(/(?=^diff --git )/m).filter(Boolean);
  for (const chunk of chunks) {
    const filePath = extractDiffHeaderPath(chunk);
    if (filePath) {
      result.set(filePath, chunk);
    }
  }
  return result;
}

function computeDirectNoIndexDiff(beforePath: string, afterPath: string): string {
  const result = spawnSync('git', ['diff', '--no-index', '--binary', '--', beforePath, afterPath], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  assertCondition(result.status === 0 || result.status === 1, 'task_diff_failed');
  return result.stdout ?? '';
}

function computeScopedFingerprint(
  repo: string,
  base: string,
  allowedPaths: readonly string[],
  extra: readonly string[],
): string {
  const candidates = listScopedDirtyAndUntrackedPaths(repo, base, allowedPaths, extra);
  const states: Record<string, EvidenceFileState> = {};
  for (const relativePath of candidates) {
    states[relativePath] = readCurrentFileState(repo, relativePath);
  }
  return hashJson(states);
}

export function generateTaskDiff(
  taskDir: string,
  actor?: { role: string; sessionId: string },
): WorkspaceDiffResult {
  const task = loadTask(taskDir);
  const workingRoot = getTaskWorkingRoot(task);
  const baseline = validateBaseline(task, { requireBlobs: true });
  const baselineKeys = Object.keys(baseline.paths);
  const scopedBefore = computeScopedFingerprint(
    workingRoot,
    task.base,
    task.allowedPaths,
    baselineKeys,
  );
  const diffDir = resolve(task.taskDir, 'evidence/diff');
  mkdirSync(diffDir, { recursive: true, mode: 0o700 });

  const candidates = listScopedDirtyAndUntrackedPaths(
    workingRoot,
    task.base,
    task.allowedPaths,
    baselineKeys,
  );
  const untrackedSet = new Set(
    splitNullSeparatedPaths(
      runGit(workingRoot, [
        'ls-files',
        '--others',
        '--exclude-standard',
        '-z',
        '--',
        ...task.allowedPaths,
      ]),
    ),
  );

  const trackedFastPaths: string[] = [];
  for (const relativePath of candidates) {
    if (!Object.hasOwn(baseline.paths, relativePath) && !untrackedSet.has(relativePath)) {
      trackedFastPaths.push(relativePath);
    }
  }
  const bulkTrackedPatches = computeTrackedBulkDiffs(workingRoot, task.base, trackedFastPaths);

  const paths: WorkspaceDiffPathEntry[] = [];
  const patches: string[] = [];

  for (const relativePath of candidates) {
    const after = readCurrentFileState(workingRoot, relativePath);
    let before: EvidenceFileState;
    let patchBody: string;

    if (Object.hasOwn(baseline.paths, relativePath)) {
      const recorded = baseline.paths[relativePath];
      before =
        recorded.kind === 'absent'
          ? { kind: 'absent' }
          : { kind: recorded.kind, mode: recorded.mode, sha256: recorded.sha256 };
      if (
        before.kind === after.kind &&
        before.mode === after.mode &&
        before.sha256 === after.sha256
      ) {
        continue;
      }
      const afterTarget =
        after.kind === 'absent' ? '/dev/null' : resolve(workingRoot, relativePath);
      patchBody = computeDirectNoIndexDiff(recorded.path, afterTarget);
    } else if (untrackedSet.has(relativePath)) {
      before = { kind: 'absent' };
      if (after.kind === 'absent') {
        continue;
      }
      patchBody = computeDirectNoIndexDiff('/dev/null', resolve(workingRoot, relativePath));
    } else {
      before = readBaseFileMetadata(workingRoot, task.base, relativePath);
      if (
        before.kind === after.kind &&
        before.mode === after.mode &&
        before.sha256 === after.sha256
      ) {
        continue;
      }
      patchBody =
        bulkTrackedPatches.get(relativePath) ??
        computeDirectNoIndexDiff('/dev/null', resolve(workingRoot, relativePath));
    }

    paths.push({ path: relativePath, before, after });
    patches.push(`\n# ${JSON.stringify(relativePath)}\n${patchBody}`);
  }

  // 仅校验 allowedPaths 范围内的文件在生成差异期间未发生竞态变动，范围外草稿不阻断。
  const scopedAfter = computeScopedFingerprint(
    workingRoot,
    task.base,
    task.allowedPaths,
    baselineKeys,
  );
  assertCondition(scopedAfter === scopedBefore, 'task_diff_version_changed');

  const finalTree = computeTreeHash(workingRoot, task.base);
  const patchPath = resolve(diffDir, `changes-${finalTree}.patch`);
  const patchBytes = Buffer.from(patches.join('\n'), 'utf8');
  writeFileAtomically(patchPath, patchBytes, 0o600);
  const patchSha256 = hashBytes(patchBytes);

  let byteOffset = 0;
  let lineOffset = 1;
  const pathIndex = paths.map((item, index) => {
    const section = patches[index];
    const entry = {
      path: item.path,
      patchStartLine: lineOffset,
      patchStartByte: byteOffset,
    };
    byteOffset += Buffer.byteLength(section) + 1;
    lineOffset += section.split('\n').length;
    return entry;
  });

  const listedPaths = paths
    .slice(0, 20)
    .map((item) => item.path)
    .join('、');
  const summary =
    paths.length === 0
      ? '允许范围内相对任务基线没有新增改动。'
      : `本次任务范围内共 ${paths.length} 项新增改动：${listedPaths}${paths.length > 20 ? ` 等 ${paths.length} 项` : ''}`;

  const baselineDigest = task.baseline!.digest;
  updateTaskInTransaction(task.taskDir, (draft) => {
    assertCondition(
      draft.id === task.id &&
        draft.base === task.base &&
        draft.baseline?.digest === baselineDigest &&
        hashJson(draft.allowedPaths) === hashJson(task.allowedPaths),
      'task_diff_binding_changed',
    );
    const previousMainSession =
      draft.diffArtifacts?.tree === finalTree
        ? draft.diffArtifacts.mainRequestedBySessionId
        : undefined;
    draft.diffArtifacts = {
      taskId: draft.id,
      base: draft.base,
      baselineDigest,
      tree: finalTree,
      patchPath,
      patchSha256,
      ...(actor?.role === 'main' || previousMainSession
        ? {
            mainRequestedBySessionId:
              actor?.role === 'main' ? actor.sessionId : previousMainSession,
          }
        : {}),
    };
  });

  return {
    tree: finalTree,
    baselineTree: baseline.tree,
    base: task.base,
    paths,
    changedCount: paths.length,
    pathIndex,
    summary,
    patch: patchPath,
    meaning:
      '这里展示的是相对任务开始时工作区的实际新增改动，不包含任务开始前你本地已有的未提交修改。完整内容见 patch 文件。',
  };
}

export function readInitialSnapshot(
  taskDir: string,
  input: { path: string; offset?: number; limit?: number },
): WorkspaceBaselineFileReadResult {
  const task = loadTask(taskDir);
  assertCondition(
    isRepoRelativePath(input.path) && !input.path.endsWith('/'),
    `invalid_initial_read_path:${String(input.path)}`,
  );
  assertCondition(isPathInScope(task.allowedPaths, input.path), 'path_outside_scope');

  const offset = input.offset ?? 1;
  const limit = input.limit ?? 80;
  assertCondition(Number.isInteger(offset) && offset >= 1, 'invalid_offset');
  assertCondition(Number.isInteger(limit) && limit >= 1 && limit <= 200, 'invalid_limit');

  const manifest = validateBaseline(task, { requireBlobs: false });
  let bytes: Buffer | null = null;
  let kind = 'absent';

  if (Object.hasOwn(manifest.paths, input.path)) {
    const entry = manifest.paths[input.path];
    kind = entry.kind;
    if (entry.kind === 'absent') {
      return { path: input.path, exists: false };
    }
    assertCondition(existsSync(entry.path), 'baseline_blob_cleaned');
    bytes = readFileSync(entry.path);
    assertCondition(hashBytes(bytes) === entry.sha256, 'baseline_content_changed');
  } else {
    const workingRoot = getTaskWorkingRoot(task);
    const blob = readGitBlobAtCommit(workingRoot, task.base, input.path);
    if (!blob) {
      return { path: input.path, exists: false };
    }
    kind = blob.kind;
    bytes = blob.bytes;
  }

  assertCondition(bytes.length <= MAX_INITIAL_READ_BYTES, 'initial_snapshot_too_large');
  const lines = bytes.toString('utf8').split('\n');
  const slice = lines.slice(offset - 1, offset - 1 + limit);
  let totalChars = 0;
  let truncated = false;
  const formatted: string[] = [];
  for (let index = 0; index < slice.length; index++) {
    let line = slice[index];
    if (line.length > MAX_LINE_CHARS) {
      line = `${line.slice(0, MAX_LINE_CHARS)}…[已截断]`;
      truncated = true;
    }
    if (totalChars + line.length > MAX_TOTAL_CHARS) {
      truncated = true;
      break;
    }
    totalChars += line.length;
    formatted.push(`${offset + index}: ${line}`);
  }
  return {
    path: input.path,
    exists: true,
    kind,
    offset,
    limit,
    totalLines: lines.length,
    truncated,
    content: formatted.join('\n'),
  };
}

export function expandTaskScope(
  taskDir: string,
  input: {
    paths: string[];
    runId: string;
    reference: string;
    expectedRevision?: number;
  },
): string[] {
  assertCondition(isValidAllowedPaths(input.paths), 'invalid_allowed_path');
  const task = loadTask(taskDir);
  assertCondition(!task.writer, 'writer_still_active');
  assertCondition(!isDispatchPending(task.entry.operation), 'dispatch_uncertain_do_not_retry');
  assertCondition(
    !task.runs.some((run) => run.status === 'running'),
    'finish_existing_run_before_scope_change',
  );
  assertCondition(!getActiveCheckAttempt(task), 'check_active_or_uncertain');

  const mergedScopes =
    task.allowedPaths.length > 0 && input.paths.length > 0
      ? [...new Set([...task.allowedPaths, ...input.paths])]
      : [];

  const workingRoot = getTaskWorkingRoot(task);
  const oldManifest = validateBaseline(task, { requireBlobs: true });
  const currentTree = computeTreeHash(workingRoot, task.base);
  const coveredScopes = oldManifest.scopes.length > 0 ? oldManifest.scopes : task.allowedPaths;
  const newPathsMap: Record<string, BaselineItem> = Object.assign(
    Object.create(null) as Record<string, BaselineItem>,
    oldManifest.paths,
  );
  const newScopes = mergedScopes.filter((scope) => !coveredScopes.includes(scope));
  const becomesRepoWide = !oldManifest.repoWide && mergedScopes.length === 0;
  const freshCandidates =
    oldManifest.repoWide || (!becomesRepoWide && newScopes.length === 0)
      ? []
      : listScopedDirtyAndUntrackedPaths(
          workingRoot,
          task.base,
          becomesRepoWide ? [] : newScopes,
        ).filter(
          (relativePath) =>
            !Object.hasOwn(newPathsMap, relativePath) &&
            !isPathInScope(coveredScopes, relativePath),
        );

  const dir = getBaselineDir(task.taskDir);
  for (const relativePath of freshCandidates) {
    newPathsMap[relativePath] = saveMaterialFile({
      repo: workingRoot,
      relativePath,
      targetDir: resolve(dir, 'files'),
      immutableTaskDir: task.taskDir,
    });
  }

  let nextBaseline = task.baseline!;
  if (freshCandidates.length > 0 || newScopes.length > 0 || becomesRepoWide) {
    const updatedManifest: BaselineManifest = {
      ...oldManifest,
      scopes: [...mergedScopes],
      repoWide: mergedScopes.length === 0,
      paths: newPathsMap,
    };
    const jsonText = `${JSON.stringify(updatedManifest, null, 2)}\n`;
    const digest = hashBytes(Buffer.from(jsonText, 'utf8'));
    const manifestPath = resolve(dir, `manifest-${digest}.json`);
    if (!existsSync(manifestPath)) {
      writeFileAtomically(manifestPath, jsonText, 0o600);
    }
    nextBaseline = { digest, manifestPath };
  }

  const { result } = updateTaskInTransaction(
    task.taskDir,
    (draft) => {
      assertCondition(!draft.writer, 'writer_still_active');
      assertCondition(!isDispatchPending(draft.entry.operation), 'dispatch_uncertain_do_not_retry');
      assertCondition(!draft.runs.some((run) => run.status === 'running'), 'scope_context_changed');
      assertCondition(!getActiveCheckAttempt(draft), 'check_active_or_uncertain');
      assertCondition(
        computeTreeHash(getTaskWorkingRoot(draft), draft.base) === currentTree,
        'scope_context_changed',
      );

      draft.approvals.push({
        id: hashJson({
          kind: 'scope',
          taskId: draft.id,
          runId: input.runId,
          scope: input.paths,
          at: draft.approvals.length,
        }).slice(0, 16),
        kind: 'scope',
        taskId: draft.id,
        runId: input.runId,
        scope: input.paths,
        evidence: { reference: input.reference },
        recordedAt: getCurrentTimestamp(),
      });
      draft.allowedPaths = mergedScopes;
      draft.baseline = nextBaseline;
      return mergedScopes;
    },
    { expectedRevision: input.expectedRevision ?? task.revision },
  );

  return result;
}

export function getRepoStatus(taskDir: string): {
  repo: string;
  head: string;
  branch: string | null;
  scope: string[];
  staged: string[];
  unstaged: string[];
  untracked: string[];
} {
  const task = loadTask(taskDir);
  const realRepo = realpathSync(getTaskWorkingRoot(task));
  const head = runGit(realRepo, ['rev-parse', '--verify', 'HEAD']).toString('utf8').trim();
  const branch = runGit(realRepo, ['branch', '--show-current']).toString('utf8').trim() || null;

  function filterPaths(raw: Buffer): string[] {
    return splitNullSeparatedPaths(raw)
      .filter(
        (relativePath) =>
          isRepoRelativePath(relativePath) && isPathInScope(task.allowedPaths, relativePath),
      )
      .sort();
  }

  return {
    repo: realRepo,
    head,
    branch,
    scope: task.allowedPaths,
    staged: filterPaths(
      runGit(realRepo, [
        'diff',
        '--cached',
        '--name-only',
        '--no-renames',
        '-z',
        '--',
        ...task.allowedPaths,
      ]),
    ),
    unstaged: filterPaths(
      runGit(realRepo, ['diff', '--name-only', '--no-renames', '-z', '--', ...task.allowedPaths]),
    ),
    untracked: filterPaths(
      runGit(realRepo, [
        'ls-files',
        '--others',
        '--exclude-standard',
        '-z',
        '--',
        ...task.allowedPaths,
      ]),
    ),
  };
}

export const sharedWorkspaceProvider: WorkspacePort = {
  mode: 'shared',
  computeTreeHash,
  computeNetDiff: generateTaskDiff,
  readBaselineFile: readInitialSnapshot,
};
