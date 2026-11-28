import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const workbenchRoot = fileURLToPath(new URL('../../../../', import.meta.url));

export function writeFileAtomically(
  file: string,
  content: string | Uint8Array,
  mode = 0o600,
): void {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let created = false;
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode });
    created = true;
    renameSync(temporary, file);
    created = false;
  } finally {
    if (created && existsSync(temporary)) {
      unlinkSync(temporary);
    }
  }
}

export function readJsonFile<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

export function isInsideDir(parent: string, child: string, includeEqual = false): boolean {
  const rel = relative(resolve(parent), resolve(child));
  if (rel === '') {
    return includeEqual;
  }
  return !rel.startsWith('..') && !rel.startsWith('/');
}
