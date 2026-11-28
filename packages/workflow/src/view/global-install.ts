import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

import { assertCondition, WorkflowError } from '#base/errors';
import { writeFileAtomically } from '#base/fs';
import { isPlainObject } from '#base/guards';

function normalizeExtensionKey(path: string, baseDir: string): string {
  const expanded = path.replace(/^~(?=\/|$)/, homedir());
  const resolved = resolve(baseDir, expanded);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function setGlobalExtension(options: {
  agentDir?: string;
  extensionPath: string;
  uninstall?: boolean;
}): {
  changed: boolean;
  settingsFile: string;
  backupFile?: string;
  extensionPath: string;
  extensionsCount: number;
} {
  const agentDir =
    options.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? resolve(homedir(), '.pi/agent');
  const uninstall = options.uninstall ?? false;
  assertCondition(existsSync(options.extensionPath), 'workflow_extension_missing');
  mkdirSync(agentDir, { recursive: true });
  const settingsFile = resolve(agentDir, 'settings.json');
  assertCondition(
    !lstatSync(settingsFile, { throwIfNoEntry: false })?.isSymbolicLink(),
    'settings_symlink_forbidden',
  );

  const rawText = existsSync(settingsFile) ? readFileSync(settingsFile, 'utf8') : '{}';
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText.replace(/^\uFEFF/, '') || '{}');
  } catch {
    throw new WorkflowError('settings_json_invalid', 'settings.json 不是有效的 JSON');
  }
  assertCondition(isPlainObject(parsed), 'settings_json_invalid');

  const currentRaw = parsed.extensions ?? [];
  assertCondition(
    Array.isArray(currentRaw) && currentRaw.every((item) => typeof item === 'string'),
    'settings_extensions_invalid',
  );
  const current = currentRaw as string[];
  const target = resolve(options.extensionPath);
  const targetKey = normalizeExtensionKey(target, agentDir);
  const kept = current.filter((item) => normalizeExtensionKey(item, agentDir) !== targetKey);
  const next = uninstall ? kept : [...kept, target];
  const changed = JSON.stringify(current) !== JSON.stringify(next);

  let backupFile: string | undefined;
  if (changed) {
    backupFile = resolve(agentDir, 'settings.json.agent-workbench.bak');
    if (existsSync(settingsFile)) {
      copyFileSync(settingsFile, backupFile);
    }
    parsed.extensions = next;
    const mode = existsSync(settingsFile) ? statSync(settingsFile).mode & 0o777 : 0o600;
    writeFileAtomically(settingsFile, `${JSON.stringify(parsed, null, 2)}\n`, mode);
  }

  return {
    changed,
    settingsFile,
    ...(backupFile && existsSync(backupFile) ? { backupFile } : {}),
    extensionPath: target,
    extensionsCount: next.length,
  };
}

export function installGlobalExtension(options: { agentDir?: string; extensionPath: string }) {
  return setGlobalExtension({ ...options, uninstall: false });
}

export function uninstallGlobalExtension(options: { agentDir?: string; extensionPath: string }) {
  return setGlobalExtension({ ...options, uninstall: true });
}
