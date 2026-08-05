import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import type { DiscoveredTest, TestLevel } from '../contracts/types.js';

const SKIP_DIRS = new Set([
  '.git',
  '.idea',
  '.vscode',
  'dist',
  'build',
  'coverage',
  'node_modules',
  'vendor',
  '.agent-forge',
]);

async function walk(root: string, maxFiles: number): Promise<string[]> {
  const files: string[] = [];
  const pending = [root];

  while (pending.length > 0 && files.length < maxFiles) {
    const current = pending.pop()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = resolve(current, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) pending.push(path);
      } else if (entry.isFile()) {
        files.push(path);
        if (files.length >= maxFiles) break;
      }
    }
  }

  return files;
}

function testId(parts: string[]): string {
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 24);
}

function inferModule(filePath: string): string | undefined {
  const match = filePath.match(/(?:modules|themes|profiles)\/(?:custom|contrib)\/([^/]+)/);
  return match?.[1];
}

function inferPhpLevel(filePath: string, content: string): TestLevel {
  if (filePath.includes('/FunctionalJavascript/') || /WebDriverTestBase/.test(content)) {
    return 'functional_javascript';
  }
  if (filePath.includes('/Functional/') || /BrowserTestBase/.test(content)) {
    return 'functional';
  }
  if (filePath.includes('/Kernel/') || /KernelTestBase/.test(content)) {
    return 'kernel';
  }
  return 'unit';
}

function parsePhpTest(projectRoot: string, file: string, content: string): DiscoveredTest | undefined {
  const relativePath = relative(projectRoot, file).split('\\').join('/');
  const classMatch = content.match(/\bclass\s+([A-Za-z_][A-Za-z0-9_]*)\s+extends\s+([A-Za-z_\\][A-Za-z0-9_\\]*)/);
  if (!classMatch) return undefined;
  const namespace = content.match(/\bnamespace\s+([^;]+);/)?.[1]?.trim();
  const methods = [...content.matchAll(/\bpublic\s+function\s+(test[A-Za-z0-9_]*)\s*\(/g)].map((match) => match[1]);
  const annotationGroups = [...content.matchAll(/@group\s+([A-Za-z0-9_.-]+)/g)].map((match) => match[1]);
  const attributeGroups = [...content.matchAll(/#\[Group\(['"]([^'"]+)['"]\)\]/g)].map((match) => match[1]);
  const module = inferModule(relativePath);
  const level = inferPhpLevel(relativePath, content);
  const associations: DiscoveredTest['source_associations'] = [
    { type: 'path', value: relativePath, evidence: 'test file path' },
  ];
  if (module) {
    associations.push({
      type: 'module',
      value: module,
      evidence: 'module inferred from Drupal extension path',
    });
  }

  return {
    test_id: testId(['phpunit', relativePath, namespace || '', classMatch[1]]),
    runner: 'phpunit',
    level,
    file_path: relativePath,
    class_name: classMatch[1],
    namespace,
    methods,
    groups: [...new Set([...annotationGroups, ...attributeGroups])],
    module,
    source_associations: associations,
  };
}

function parseJavascriptTest(projectRoot: string, file: string, content: string): DiscoveredTest {
  const relativePath = relative(projectRoot, file).split('\\').join('/');
  const methods = [...content.matchAll(/\b(?:it|test)\s*\(\s*['"]([^'"]+)['"]/g)].map((match) => match[1]);
  const groups = [...content.matchAll(/\bdescribe\s*\(\s*['"]([^'"]+)['"]/g)].map((match) => match[1]);
  const module = inferModule(relativePath);
  const associations: DiscoveredTest['source_associations'] = [
    { type: 'path', value: relativePath, evidence: 'test file path' },
  ];
  if (module) {
    associations.push({
      type: 'module',
      value: module,
      evidence: 'module inferred from Drupal extension path',
    });
  }
  return {
    test_id: testId(['javascript', relativePath]),
    runner: 'javascript',
    level: 'javascript',
    file_path: relativePath,
    methods,
    groups,
    module,
    source_associations: associations,
  };
}

function isContribPath(path: string): boolean {
  return /(?:^|\/)(?:modules|themes|profiles)\/contrib\//.test(path);
}

function isTestFile(path: string): boolean {
  return /Test\.php$/.test(path) || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path);
}

export async function discoverTests(
  projectRoot: string,
  options: {
    include_contrib: boolean;
    levels?: TestLevel[];
    module?: string;
    limit: number;
  },
): Promise<{
  tests: DiscoveredTest[];
  scanned_files: number;
  truncated: boolean;
}> {
  const candidates = (await walk(projectRoot, Math.max(options.limit * 20, 2_000)))
    .filter((file) => isTestFile(relative(projectRoot, file).split('\\').join('/')));

  const tests: DiscoveredTest[] = [];
  for (const file of candidates) {
    const relativePath = relative(projectRoot, file).split('\\').join('/');
    if (!options.include_contrib && isContribPath(relativePath)) continue;

    let parsed: DiscoveredTest | undefined;
    const content = await readFile(file, 'utf8');
    if (file.endsWith('.php')) {
      parsed = parsePhpTest(projectRoot, file, content);
    } else {
      parsed = parseJavascriptTest(projectRoot, file, content);
    }
    if (!parsed) continue;
    if (options.levels?.length && !options.levels.includes(parsed.level)) continue;
    if (options.module && parsed.module !== options.module) continue;
    tests.push(parsed);
    if (tests.length >= options.limit) break;
  }

  tests.sort((a, b) => a.file_path.localeCompare(b.file_path));
  return {
    tests,
    scanned_files: candidates.length,
    truncated: tests.length >= options.limit && candidates.length > tests.length,
  };
}
