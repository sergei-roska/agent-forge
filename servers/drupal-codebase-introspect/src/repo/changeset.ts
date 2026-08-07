import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ChangedLineRange {
  start: number;
  end: number;
}

export interface RawChange {
  path: string;
  status: string; // A | M | D | R | ? (untracked)
  old_path?: string;
  changed_lines: ChangedLineRange[];
}

export type ClassifyMode = 'staged' | 'worktree' | 'range';

async function git(rootDir: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd: rootDir, maxBuffer: 20 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`git ${args.join(' ')} failed: ${message}`);
  }
}

/**
 * Collect the raw changeset for the requested mode with per-file status and added-line
 * ranges parsed from a unified=0 diff. Untracked files (worktree mode) are included with
 * status '?' and their full line span as a single range.
 */
export async function collectChangeset(
  rootDir: string,
  mode: ClassifyMode,
  base?: string,
  head?: string,
): Promise<RawChange[]> {
  const diffArgs = ['diff', '--unified=0', '--no-color', '--no-ext-diff'];
  if (mode === 'staged') {
    diffArgs.push('--cached');
  } else if (mode === 'range') {
    if (!base) throw new Error('range mode requires a base ref.');
    diffArgs.push(head ? `${base}..${head}` : base);
  }

  const diffOutput = await git(rootDir, diffArgs);
  const changes = parseUnifiedDiff(diffOutput);

  if (mode === 'worktree') {
    const untracked = (await git(rootDir, ['ls-files', '--others', '--exclude-standard']))
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    for (const path of untracked) {
      if (changes.some((change) => change.path === path)) continue;
      const lineCount = await countLines(resolve(rootDir, path));
      changes.push({
        path,
        status: '?',
        changed_lines: lineCount > 0 ? [{ start: 1, end: lineCount }] : [],
      });
    }
  }

  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

function parseUnifiedDiff(diff: string): RawChange[] {
  const changes: RawChange[] = [];
  const blocks = diff.split(/^diff --git /m).slice(1);

  for (const block of blocks) {
    const lines = block.split('\n');
    let status = 'M';
    let oldPath: string | undefined;
    let newPath: string | undefined;

    const headerMatch = lines[0].match(/a\/(.+?) b\/(.+)$/);
    if (headerMatch) {
      oldPath = headerMatch[1];
      newPath = headerMatch[2];
    }

    for (const line of lines) {
      if (line.startsWith('new file mode')) status = 'A';
      else if (line.startsWith('deleted file mode')) status = 'D';
      else if (line.startsWith('rename from')) {
        status = 'R';
        oldPath = line.replace('rename from ', '').trim();
      } else if (line.startsWith('rename to')) {
        newPath = line.replace('rename to ', '').trim();
      } else if (line.startsWith('+++ b/')) {
        newPath = line.replace('+++ b/', '').trim();
      } else if (line.startsWith('--- a/') && status === 'D') {
        oldPath = line.replace('--- a/', '').trim();
      }
    }

    const path = status === 'D' ? oldPath ?? newPath : newPath ?? oldPath;
    if (!path || path === '/dev/null') continue;

    const changedLines: ChangedLineRange[] = [];
    for (const line of lines) {
      const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
      if (hunk) {
        const start = Number(hunk[1]);
        const span = hunk[2] === undefined ? 1 : Number(hunk[2]);
        if (span > 0) {
          changedLines.push({ start, end: start + span - 1 });
        }
      }
    }

    changes.push({
      path,
      status,
      old_path: status === 'R' ? oldPath : undefined,
      changed_lines: mergeRanges(changedLines),
    });
  }

  return changes;
}

function mergeRanges(ranges: ChangedLineRange[]): ChangedLineRange[] {
  if (ranges.length <= 1) return ranges;
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const merged: ChangedLineRange[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = sorted[i];
    if (cur.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, cur.end);
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

async function countLines(absPath: string): Promise<number> {
  try {
    const content = await readFile(absPath, 'utf8');
    if (!content) return 0;
    return content.split('\n').length;
  } catch {
    return 0;
  }
}
