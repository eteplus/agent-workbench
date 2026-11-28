import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

import { assertCondition, WorkflowError } from '#base/errors';
import type { GitState } from '#base/types';

const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export function runGit(repo: string, args: readonly string[]): Buffer {
  return execFileSync('git', ['-C', repo, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: GIT_MAX_BUFFER,
  });
}

export function runGitSafe(
  repo: string,
  args: readonly string[],
): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const result = spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: GIT_MAX_BUFFER,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

export function findProjectRoot(cwd: string): string {
  const result = runGitSafe(cwd, ['rev-parse', '--show-toplevel']);
  assertCondition(
    result.status === 0 && result.stdout.trim().length > 0,
    'workflow_requires_git_project',
  );
  return realpathSync(result.stdout.trim());
}

export function isGitIgnored(repo: string, targetPath: string): boolean {
  const result = runGitSafe(repo, ['check-ignore', '-q', '--', targetPath]);
  return result.status === 0;
}

export function isGitTracked(repo: string, targetPath: string): boolean {
  const result = runGitSafe(repo, ['ls-files', '--', targetPath]);
  assertCondition(result.status === 0, 'git_tracked_query_failed');
  return result.stdout.trim().length > 0;
}

export function hasGitCommit(repo: string, commit: string): boolean {
  const result = runGitSafe(repo, ['cat-file', '-e', `${commit}^{commit}`]);
  return result.status === 0;
}

export function readGitState(repo: string): GitState {
  const head = runGit(repo, ['rev-parse', '--verify', 'HEAD']).toString('utf8').trim();
  const branch = runGit(repo, ['branch', '--show-current']).toString('utf8').trim() || null;
  const index = createHash('sha256')
    .update(runGit(repo, ['ls-files', '--stage', '-z']))
    .digest('hex');
  return { head, branch, index };
}

export function isValidGitState(value: unknown): value is GitState {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const state = value as Partial<GitState>;
  return (
    typeof state.head === 'string' &&
    state.head.length > 0 &&
    (state.branch === null || typeof state.branch === 'string') &&
    typeof state.index === 'string' &&
    /^[0-9a-f]{64}$/.test(state.index)
  );
}

export function isSameGitState(left: unknown, right: unknown): boolean {
  return (
    isValidGitState(left) &&
    isValidGitState(right) &&
    left.head === right.head &&
    left.branch === right.branch &&
    left.index === right.index
  );
}

export function listGitStateChanges(
  start: GitState,
  current: GitState,
): readonly ('head' | 'branch' | 'index')[] {
  return (['head', 'branch', 'index'] as const).filter((key) => start[key] !== current[key]);
}

export function splitNullSeparatedPaths(buffer: Buffer): string[] {
  return buffer.toString('utf8').split('\0').filter(Boolean);
}

export function computeTreeHash(repo: string, base: string, exclude?: string): string {
  const resolved = runGit(repo, [
    'rev-parse',
    `${base}^{commit}`,
    'HEAD^{commit}',
    '--show-toplevel',
  ])
    .toString('utf8')
    .trim()
    .split('\n');
  const canonicalRepo = realpathSync(resolved.at(-1) ?? repo);
  if (runGit(canonicalRepo, ['ls-files', '-u', '-z']).length > 0) {
    throw new WorkflowError('unmerged_index', '工作区存在未解决的合并冲突');
  }
  const names = Buffer.concat([
    runGit(canonicalRepo, [
      '-c',
      'core.filemode=true',
      'diff',
      '--no-ext-diff',
      '--no-renames',
      '--name-only',
      '-z',
      base,
      '--',
    ]),
    runGit(canonicalRepo, ['ls-files', '-o', '--exclude-standard', '-z']),
  ]);
  const hash = createHash('sha1');
  const ignored = exclude
    ? resolve(realpathSync(dirname(resolve(canonicalRepo, exclude))), basename(exclude))
    : undefined;
  for (const name of [...new Set(splitNullSeparatedPaths(names))].sort()) {
    const filePath = resolve(canonicalRepo, name);
    if (filePath === ignored) {
      continue;
    }
    let mode: string;
    let content: Buffer;
    try {
      const stat = lstatSync(filePath);
      if (stat.isSymbolicLink()) {
        mode = '120000';
        content = Buffer.from(readlinkSync(filePath));
      } else if (stat.isFile()) {
        mode = stat.mode & 0o111 ? '100755' : '100644';
        content = readFileSync(filePath);
      } else {
        throw new WorkflowError('unsupported_file_type', name);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      mode = 'deleted';
      content = Buffer.alloc(0);
    }
    const digest = createHash('sha1').update(content).digest('hex');
    hash.update(`${name}\0${mode}\0${digest}\0`);
  }
  return hash.digest('hex');
}

export function readGitBlobAtCommit(
  repo: string,
  commit: string,
  relativePath: string,
): { kind: 'file' | 'link'; mode: number; bytes: Buffer } | null {
  const info = runGit(repo, ['ls-tree', '-z', commit, '--', relativePath]).toString('utf8');
  if (!info) {
    return null;
  }
  const match = /^(\d+) blob ([0-9a-f]+)\t/.exec(info);
  assertCondition(match, `diff_unsupported_git_entry:${relativePath}`);
  const bytes = runGit(repo, ['cat-file', 'blob', match[2]]);
  return {
    kind: match[1] === '120000' ? 'link' : 'file',
    mode: Number.parseInt(match[1], 8) & 0o777,
    bytes,
  };
}
