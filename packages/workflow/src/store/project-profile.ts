import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

import { assertCondition } from '#base/errors';
import { writeFileAtomically } from '#base/fs';
import type { ProjectProfile } from '#base/types';
import { validateProjectProfile } from '#domain/profile';
import { isGitIgnored } from '#git/client';

const PROFILE_REL = '.agents/workflow/project.json';

export function getProjectProfilePath(repo: string): string {
  return resolve(realpathSync(repo), PROFILE_REL);
}

export function readProjectProfileRaw(repo: string): string | null {
  const file = getProjectProfilePath(repo);
  if (!existsSync(file)) {
    return null;
  }
  assertCondition(!lstatSync(file).isSymbolicLink(), 'project_profile_symlink_forbidden');
  return readFileSync(file, 'utf8');
}

export function loadProjectProfile(repo: string): ProjectProfile | null {
  const raw = readProjectProfileRaw(repo);
  if (raw === null) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    assertCondition(false, 'project_profile_invalid: 项目配置 JSON 格式错误');
  }
  return validateProjectProfile(parsed);
}

export function saveProjectProfile(
  repo: string,
  profile: ProjectProfile,
  expectedRaw?: string | null,
): ProjectProfile {
  const validated = validateProjectProfile(profile);
  const realRepo = realpathSync(repo);
  const file = getProjectProfilePath(realRepo);
  assertCondition(
    isGitIgnored(realRepo, PROFILE_REL),
    'project_workflow_directory_must_be_git_ignored',
  );
  if (expectedRaw !== undefined) {
    assertCondition(readProjectProfileRaw(realRepo) === expectedRaw, 'project_profile_changed');
  }
  writeFileAtomically(file, `${JSON.stringify(validated, null, 2)}\n`, 0o600);
  return validated;
}
