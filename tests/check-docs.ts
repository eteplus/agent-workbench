// 文档结构与机械规范检查：本地链接、标题锚点、小节指针、源码路径、指南工具同步与禁用模式。可被测试直接调用，也可由 vpx 独立执行。
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function listMarkdownUnder(root: string, folder: string): string[] {
  const target = resolve(root, folder);
  if (!existsSync(target)) {
    return [];
  }
  return readdirSync(target, { recursive: true })
    .filter((entry) => String(entry).endsWith('.md'))
    .map((entry) => `${folder}/${String(entry)}`);
}

export function docFiles(root: string): string[] {
  return [
    'README.md',
    'AGENTS.md',
    ...listMarkdownUnder(root, '.agents/rules'),
    ...['core', 'runtimes', 'skills', 'tests'].flatMap((folder) => listMarkdownUnder(root, folder)),
  ];
}

export function checkDocLinks(root: string) {
  function read(path: string) {
    return readFileSync(resolve(root, path), 'utf8');
  }
  for (const path of docFiles(root)) {
    for (const [, target] of read(path).matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      if (target.includes('://')) {
        continue;
      }
      const [file, anchor] = target.split('#');
      const destination = file ? resolve(root, dirname(path), file) : resolve(root, path);
      assert.ok(existsSync(destination), `${path}: ${target}`);
      if (anchor) {
        const headings = readFileSync(destination, 'utf8')
          .split('\n')
          .filter((line) => /^#{1,6} /.test(line))
          .map((line) =>
            line
              .replace(/^#+ /, '')
              .toLowerCase()
              .replace(/[^\p{L}\p{N}\s_-]/gu, '')
              .replace(/\s/g, '-'),
          );
        assert.ok(headings.includes(decodeURIComponent(anchor)), `${path}: ${target}`);
      }
    }
  }
}

export function checkDocPointers(root: string) {
  function read(path: string) {
    return readFileSync(resolve(root, path), 'utf8');
  }
  for (const path of docFiles(root)) {
    const content = read(path);
    if (path.startsWith('core/') || path.startsWith('runtimes/') || path.startsWith('skills/')) {
      assert.doesNotMatch(
        content,
        /\.agents\/rules\//,
        `${path}: core/runtimes/skills docs must remain self-contained and must not reference .agents/rules/`,
      );
    }
    for (const [, target, sections] of content.matchAll(
      /`((?:core|runtimes|skills)\/[^`<>?*]+\.md)`(?: §(\d[\d.§、–,\- ]*))?/g,
    )) {
      assert.ok(existsSync(resolve(root, target)), `${path}: ${target}`);
      for (const section of sections?.match(/\d+(?:\.\d+)?/g) ?? []) {
        const escaped = section.replaceAll('.', '\\.');
        assert.match(
          read(target),
          new RegExp(`^#{1,6} ${escaped}[. ]`, 'm'),
          `${path}: ${target} §${section}`,
        );
      }
    }
  }
}

export function checkCodePathReferences(root: string) {
  const targets = [...docFiles(root), 'docs/workflow-guide.html'];
  const pathPattern = /(?:packages|tests|docs)\/[A-Za-z0-9_./-]+\.(?:ts|js|json|md|html|yml|yaml)/g;
  for (const filePath of targets) {
    const absPath = resolve(root, filePath);
    if (!existsSync(absPath)) {
      continue;
    }
    const content = readFileSync(absPath, 'utf8');
    for (const match of content.matchAll(pathPattern)) {
      const ref = match[0];
      const index = match.index ?? 0;
      if (content.slice(Math.max(0, index - 7), index) === '<repo>/') {
        continue;
      }
      assert.ok(existsSync(resolve(root, ref)), `${filePath}: missing path reference "${ref}"`);
    }
  }
}

export function checkWorkflowGuideConsistency(root: string) {
  const guidePath = 'docs/workflow-guide.html';
  const guideContent = readFileSync(resolve(root, guidePath), 'utf8');
  const toolsStart = guideContent.indexOf('const TOOLS = {');
  const toolsEnd = guideContent.indexOf('const ROLES = [', toolsStart);
  assert.ok(
    toolsStart >= 0 && toolsEnd > toolsStart,
    `${guidePath}: missing TOOLS / ROLES section`,
  );

  const guideTools = new Set<string>();
  for (const match of guideContent.slice(toolsStart, toolsEnd).matchAll(/'(workflow_[a-z_]+)'/g)) {
    guideTools.add(match[1]!);
  }

  const piSrcDir = resolve(root, 'packages/pi/src');
  const registeredTools = new Set<string>();
  for (const entry of readdirSync(piSrcDir)) {
    if (!entry.startsWith('workflow-tools-') || !entry.endsWith('.ts')) {
      continue;
    }
    const source = readFileSync(resolve(piSrcDir, entry), 'utf8');
    for (const match of source.matchAll(/name:\s*'(workflow_[a-z_]+)'/g)) {
      registeredTools.add(match[1]!);
    }
  }
  assert.deepEqual([...guideTools].sort(), [...registeredTools].sort());

  const deprecatedTokens = ['/workflow:finalize', 'PROPOSED', 'REJECTED'];
  for (const filePath of [...docFiles(root), guidePath]) {
    const content = readFileSync(resolve(root, filePath), 'utf8');
    for (const token of deprecatedTokens) {
      const tokenRegex = new RegExp(
        `(?<![A-Za-z0-9_])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`,
      );
      assert.doesNotMatch(content, tokenRegex, `${filePath}: deprecated token "${token}"`);
    }
  }
}

export function checkMechanicalConventions(root: string) {
  const workflowSrc = resolve(root, 'packages/workflow/src');
  for (const entry of readdirSync(workflowSrc, { recursive: true })) {
    const rel = String(entry);
    if (rel === 'index.ts') {
      continue;
    }
    assert.ok(
      !(rel === 'index.ts' || rel.endsWith('/index.ts')),
      `packages/workflow/src/${rel}: nested index.ts barrel file is forbidden`,
    );
  }

  const packagesDir = resolve(root, 'packages');
  for (const pkg of readdirSync(packagesDir)) {
    const srcDir = resolve(packagesDir, pkg, 'src');
    if (!existsSync(srcDir)) {
      continue;
    }
    for (const entry of readdirSync(srcDir, { recursive: true })) {
      const rel = String(entry);
      if (!rel.endsWith('.ts')) {
        continue;
      }
      const source = readFileSync(resolve(srcDir, rel), 'utf8');
      assert.doesNotMatch(
        source,
        /\bfunction\s+areValid[A-Za-z0-9_]*/,
        `packages/${pkg}/src/${rel}: use isValid* instead of areValid*`,
      );
    }
  }
}

export function checkDocs(root: string) {
  checkDocLinks(root);
  checkDocPointers(root);
  checkCodePathReferences(root);
  checkWorkflowGuideConsistency(root);
  checkMechanicalConventions(root);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  checkDocs(
    process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL('../', import.meta.url)),
  );
}
