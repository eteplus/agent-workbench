import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { resolve } from 'node:path';

import { getCurrentTimestamp } from '#base/clock';
import { hashBytes, hashJson } from '#base/crypto';
import { assertCondition } from '#base/errors';
import { isPlainObject } from '#base/guards';
import type {
  BaselineManifest,
  EvidenceFileState,
  EvidencePathState,
  ImplementationEvidence,
  RunTerminalStatus,
} from '#base/types';
import { readGitBlobAtCommit, runGit, splitNullSeparatedPaths } from '#git/client';

import { isPathInScope, isRepoRelativePath } from './paths.ts';

export function computeEvidenceDigest(evidence: Omit<ImplementationEvidence, 'digest'>): string {
  return hashJson(evidence);
}

function isSameFileState(left: EvidenceFileState, right: EvidenceFileState): boolean {
  return left.kind === right.kind && left.mode === right.mode && left.sha256 === right.sha256;
}

export function readCurrentFileState(repo: string, relativePath: string): EvidenceFileState {
  const source = resolve(repo, relativePath);
  const info = lstatSync(source, { throwIfNoEntry: false });
  if (!info) {
    return { kind: 'absent' };
  }
  assertCondition(info.isFile() || info.isSymbolicLink(), `unsupported_file_type:${relativePath}`);
  const isLink = info.isSymbolicLink();
  const bytes = isLink ? Buffer.from(readlinkSync(source)) : readFileSync(source);
  return {
    kind: isLink ? 'link' : 'file',
    mode: info.mode & 0o777,
    sha256: hashBytes(bytes),
  };
}

export function readBaseFileState(
  repo: string,
  base: string,
  relativePath: string,
): EvidenceFileState {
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

function readVerifiedBaselineManifest(file: string, digest: string): BaselineManifest {
  const bytes = readFileSync(file);
  assertCondition(hashBytes(bytes) === digest, 'baseline_manifest_changed');
  const record = JSON.parse(bytes.toString('utf8')) as BaselineManifest;
  assertCondition(isPlainObject(record.paths), 'baseline_binding_invalid');
  return record;
}

function getBaselineFileState(
  repo: string,
  base: string,
  manifest: BaselineManifest,
  relativePath: string,
): EvidenceFileState {
  if (Object.hasOwn(manifest.paths, relativePath)) {
    const item = manifest.paths[relativePath];
    if (item.kind === 'absent') {
      return { kind: 'absent' };
    }
    return { kind: item.kind, mode: item.mode, sha256: item.sha256 };
  }
  return readBaseFileState(repo, base, relativePath);
}

export function listChangedPathsInScope(
  repo: string,
  base: string,
  allowedPaths: readonly string[],
  manifest: BaselineManifest,
): Map<string, EvidencePathState> {
  const candidates = new Set<string>([
    ...splitNullSeparatedPaths(
      runGit(repo, ['diff', '--name-only', '--no-renames', '-z', base, '--', ...allowedPaths]),
    ),
    ...splitNullSeparatedPaths(
      runGit(repo, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...allowedPaths]),
    ),
    ...Object.keys(manifest.paths),
  ]);
  const changed = new Map<string, EvidencePathState>();
  for (const relativePath of [...candidates].sort()) {
    if (!isRepoRelativePath(relativePath) || !isPathInScope(allowedPaths, relativePath)) {
      continue;
    }
    const before = getBaselineFileState(repo, base, manifest, relativePath);
    const after = readCurrentFileState(repo, relativePath);
    if (!isSameFileState(before, after)) {
      changed.set(relativePath, { before, after });
    }
  }
  return changed;
}

export function buildImplementationEvidence(params: {
  repo: string;
  base: string;
  allowedPaths: readonly string[];
  baselineManifest: string;
  baselineDigest: string;
  status?: RunTerminalStatus;
}): ImplementationEvidence {
  const manifest = readVerifiedBaselineManifest(params.baselineManifest, params.baselineDigest);
  const changed = listChangedPathsInScope(params.repo, params.base, params.allowedPaths, manifest);

  const changedPaths: Record<string, EvidencePathState> = {};
  for (const [relativePath, state] of [...changed.entries()].sort((left, right) =>
    left[0].localeCompare(right[0]),
  )) {
    changedPaths[relativePath] = state;
  }

  const body: Omit<ImplementationEvidence, 'digest'> = {
    repo: params.repo,
    base: params.base,
    allowedPaths: [...params.allowedPaths],
    baselineManifest: params.baselineManifest,
    baselineDigest: params.baselineDigest,
    changedPaths,
    createdAt: getCurrentTimestamp(),
  };
  return { ...body, digest: computeEvidenceDigest(body) };
}

function isValidFileState(value: unknown): value is EvidenceFileState {
  if (!isPlainObject(value)) {
    return false;
  }
  if (value.kind === 'absent') {
    return true;
  }
  return (
    (value.kind === 'file' || value.kind === 'link') &&
    typeof value.mode === 'number' &&
    typeof value.sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(value.sha256)
  );
}

function isValidPathMap(value: unknown): value is Record<string, EvidencePathState> {
  if (!isPlainObject(value)) {
    return false;
  }
  return Object.entries(value).every(
    ([path, state]) =>
      isRepoRelativePath(path) &&
      isPlainObject(state) &&
      isValidFileState(state.before) &&
      isValidFileState(state.after),
  );
}

export function isValidImplementationEvidence(value: unknown): value is ImplementationEvidence {
  if (!isPlainObject(value)) {
    return false;
  }
  if (
    typeof value.repo !== 'string' ||
    typeof value.base !== 'string' ||
    !Array.isArray(value.allowedPaths) ||
    typeof value.baselineManifest !== 'string' ||
    typeof value.baselineDigest !== 'string' ||
    typeof value.createdAt !== 'string' ||
    typeof value.digest !== 'string' ||
    !isValidPathMap(value.changedPaths)
  ) {
    return false;
  }
  const { digest, ...rest } = value as ImplementationEvidence;
  return computeEvidenceDigest(rest) === digest;
}

export function isImplementationEvidenceScopeStale(
  evidence: ImplementationEvidence,
  current: { base: string; baselineDigest?: string; allowedPaths: readonly string[] },
): boolean {
  return (
    evidence.base !== current.base ||
    evidence.baselineDigest !== current.baselineDigest ||
    JSON.stringify(evidence.allowedPaths) !== JSON.stringify(current.allowedPaths)
  );
}

export type ImplementationEvidenceAssessment = {
  valid: boolean;
  modifiedPaths: string[];
  addedScopedPaths: string[];
};

export function checkImplementationEvidence(
  evidence: ImplementationEvidence,
): ImplementationEvidenceAssessment {
  assertCondition(isValidImplementationEvidence(evidence), 'implementation_evidence_invalid');
  const manifest = readVerifiedBaselineManifest(evidence.baselineManifest, evidence.baselineDigest);
  const changedNow = listChangedPathsInScope(
    evidence.repo,
    evidence.base,
    evidence.allowedPaths,
    manifest,
  );

  const modifiedPaths: string[] = [];
  for (const [path, recorded] of Object.entries(evidence.changedPaths)) {
    const current = readCurrentFileState(evidence.repo, path);
    if (!isSameFileState(current, recorded.after)) {
      modifiedPaths.push(path);
    }
  }

  const addedScopedPaths: string[] = [];
  for (const path of changedNow.keys()) {
    if (!Object.hasOwn(evidence.changedPaths, path)) {
      addedScopedPaths.push(path);
    }
  }

  return {
    valid: modifiedPaths.length === 0 && addedScopedPaths.length === 0,
    modifiedPaths,
    addedScopedPaths,
  };
}

export function assertImplementationEvidenceCurrent(evidence: ImplementationEvidence): void {
  const result = checkImplementationEvidence(evidence);
  if (result.modifiedPaths.length > 0) {
    assertCondition(
      false,
      `implementation_evidence_changed: 实施后记录的范围内文件又发生了变化：${result.modifiedPaths.join('、')}`,
    );
  }
  if (result.addedScopedPaths.length > 0) {
    assertCondition(
      false,
      `implementation_evidence_changed: 允许范围内出现了新的改动文件：${result.addedScopedPaths.join('、')}`,
    );
  }
}
