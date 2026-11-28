import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

import { assertCondition } from '#base/errors';
import { isInsideDir } from '#base/fs';

const RESERVED_SEGMENTS = new Set(['.git', '.pi', '.agents']);

export function isPathInScope(scopes: readonly string[], relativePath: string): boolean {
  return (
    scopes.length === 0 ||
    scopes.some(
      (scope) =>
        relativePath === scope.replace(/\/$/, '') ||
        (scope.endsWith('/') && relativePath.startsWith(scope)),
    )
  );
}

export function isRepoRelativePath(path: unknown): path is string {
  if (typeof path !== 'string' || !path || isAbsolute(path)) {
    return false;
  }
  const normalized = path.replace(/\/$/, '');
  if (!normalized || normalized === '.' || normalized === '..') {
    return false;
  }
  const segments = normalized.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return false;
  }
  if (segments.some((segment) => RESERVED_SEGMENTS.has(segment.toLowerCase()))) {
    return false;
  }
  return true;
}

export function isValidAllowedPaths(paths: unknown): paths is string[] {
  return (
    Array.isArray(paths) &&
    paths.every((item) => isRepoRelativePath(item) && !item.includes('*') && !item.includes('?'))
  );
}

export function formatScopeDescription(paths: readonly string[]): string {
  return paths.length === 0 ? '仓库内所有普通业务文件（不含 .git/.pi/.agents）' : paths.join('、');
}

export function resolveRealPath(targetPath: string): string {
  const absolute = resolve(targetPath);
  let cursor = absolute;
  while (!lstatSync(cursor, { throwIfNoEntry: false })) {
    const parent = dirname(cursor);
    if (parent === cursor) {
      return absolute;
    }
    cursor = parent;
  }
  const realCursor = realpathSync(cursor);
  return resolve(realCursor, relative(cursor, absolute));
}

export function resolvePathInsideRepo(
  repo: string,
  targetPath: string,
): {
  absolute: string;
  relativePath: string;
} {
  const realRepo = realpathSync(repo);
  const absolute = resolveRealPath(resolve(realRepo, targetPath));
  assertCondition(isInsideDir(realRepo, absolute, false), 'path_outside_repo');
  const relativePath = relative(realRepo, absolute).replaceAll('\\', '/');
  assertCondition(isRepoRelativePath(relativePath), 'path_forbidden');
  return { absolute, relativePath };
}

export function getTaskWorkingRoot(task: { repo: string; worktreePath?: string | null }): string {
  return task.worktreePath ?? task.repo;
}
