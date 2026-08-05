import { describe, expect, it } from 'vitest';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  databaseFingerprint,
  redactSecrets,
  resolveInside,
  resolveSafeWritePath,
} from '../src/runtime/safety.js';

describe('runtime safety', () => {
  it('rejects paths outside the project root', () => {
    expect(() => resolveInside('/tmp/project', '../outside')).toThrow(/escapes project_root/);
  });

  it('rejects writes through a symlink outside the project root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'drupal-testing-root-'));
    const outside = await mkdtemp(join(tmpdir(), 'drupal-testing-outside-'));
    try {
      await symlink(outside, join(root, 'linked'));
      await expect(resolveSafeWritePath(root, 'linked/file.php')).rejects.toThrow(/symlink outside/);
    } finally {
      await Promise.all([
        rm(root, { recursive: true, force: true }),
        rm(outside, { recursive: true, force: true }),
      ]);
    }
  });

  it('creates a stable password-free database fingerprint', () => {
    const first = databaseFingerprint('mysql://tester:secret@database:3306/drupal_test');
    const second = databaseFingerprint('mysql://tester:different@database:3306/drupal_test');

    expect(first.fingerprint).toBe(second.fingerprint);
    expect(first.descriptor).toBe('mysql:database:3306:drupal_test:tester');
    expect(JSON.stringify(first)).not.toContain('secret');
  });

  it('redacts common credentials from runner output', () => {
    const output = redactSecrets(
      'password=hunter2 Authorization: Bearer abc.def.ghi mysql://user:pass@db/test',
    );

    expect(output).not.toContain('hunter2');
    expect(output).not.toContain('abc.def.ghi');
    expect(output).not.toContain('user:pass');
  });
});
