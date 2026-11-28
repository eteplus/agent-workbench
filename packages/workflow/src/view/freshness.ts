import { statSync } from 'node:fs';

import { hashBytes } from '#base/crypto';
import { getTaskStableDigest } from '#base/projection';
import type { TaskSnapshot } from '#base/types';
import { getTaskWorkingRoot } from '#domain/paths';
import { runGit } from '#git/client';

function getFileSignal(file: string): string {
  const stat = statSync(file, { throwIfNoEntry: false });
  return stat ? `${file}:${stat.mtimeMs}:${stat.size}` : `${file}:missing`;
}

export function computePanelSignal(task: TaskSnapshot): string {
  const parts = [getTaskStableDigest(task)];
  try {
    parts.push(
      runGit(getTaskWorkingRoot(task), ['status', '--porcelain=v2', '--branch']).toString('utf8'),
    );
  } catch {
    parts.push('git-status-failed');
  }
  for (const run of task.runs) {
    parts.push(getFileSignal(run.sessionFile), getFileSignal(run.reportPath));
  }
  const diffPatch = task.entry.mainReview?.diffPatch ?? task.diffArtifacts?.patchPath;
  if (diffPatch) {
    parts.push(getFileSignal(diffPatch));
  }
  const manifestPath = task.baseline?.manifestPath;
  if (manifestPath) {
    parts.push(getFileSignal(manifestPath));
  }
  return hashBytes(parts.join('\n'));
}
