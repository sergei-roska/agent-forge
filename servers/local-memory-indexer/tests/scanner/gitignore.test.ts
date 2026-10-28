import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FilterRules } from '../../src/indexer/scanner/FilterRules.js';

describe('FilterRules — nested gitignore scope', () => {
  let root: string;
  afterEach(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); });

  it('keeps negation, anchoring, and slashless recursion relative to nested rules', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-ignore-'));
    fs.mkdirSync(path.join(root, 'src', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', '.gitignore'), [
      '*.generated.ts',
      '!keep.generated.ts',
      '/root.ts',
      '',
    ].join('\n'));
    const rules = new FilterRules(root, {});
    const file = (relative: string) => rules.shouldSkip(path.join(root, relative), 10);

    expect(file('src/sub/file.generated.ts')).toBe(true);
    expect(file('src/keep.generated.ts')).toBe(false);
    expect(file('src/sub/keep.generated.ts')).toBe(false);
    expect(file('src/root.ts')).toBe(true);
    expect(file('src/sub/root.ts')).toBe(false);
  });

  it('does not let nested negations restore an excluded ancestor or bypass built-in and include filters', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-ignore-'));
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, '.gitignore'), 'src/\n');
    fs.writeFileSync(path.join(root, 'src', '.gitignore'), '!keep.ts\n!keep.png\n');
    const rules = new FilterRules(root, { includeGlobs: ['src/keep.ts'] });

    expect(rules.shouldSkipDir(path.join(root, 'src'))).toBe(true);
    expect(rules.shouldSkip(path.join(root, 'src', 'keep.ts'), 10)).toBe(true);
    expect(rules.shouldSkip(path.join(root, 'src', 'keep.png'), 10)).toBe(true);
  });
});
