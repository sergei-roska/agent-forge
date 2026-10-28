import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConcurrencyLock } from '../../src/indexer/ConcurrencyLock.js';
import { LOCK_TTL_MS } from '../../src/constants.js';

describe('persistent project leases', () => {
  const originalRoot = process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
  let root: string | undefined;

  afterEach(() => {
    if (originalRoot === undefined) delete process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
    else process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = originalRoot;
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  function setup(): string {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-lock-test-'));
    process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = root;
    return '/lease/project';
  }

  it('serializes independent coordinators through the shared lease database', () => {
    const project = setup();
    const first = new ConcurrencyLock();
    const second = new ConcurrencyLock();

    expect(first.reserve(project, 'run-1').acquired).toBe(true);
    expect(second.reserve(project, 'run-2')).toMatchObject({
      acquired: false,
      existing_run_id: 'run-1',
    });
    expect(second.release(project, 'run-2')).toBe(false);
    expect(second.reserve(project, 'run-3').acquired).toBe(false);
    expect(first.release(project, 'run-1')).toBe(true);
    expect(second.reserve(project, 'run-4').acquired).toBe(true);
  });

  it('does not expire a live same-process owner based on total run age', () => {
    const project = setup();
    const lock = new ConcurrencyLock();

    expect(lock.reserve(project, 'run-live', 1000).acquired).toBe(true);
    expect(lock.reserve(project, 'run-other', 1000 + LOCK_TTL_MS * 20)).toMatchObject({
      acquired: false,
      existing_run_id: 'run-live',
    });
    expect(lock.release(project, 'run-live')).toBe(true);
  });

  it('allows takeover only after a foreign heartbeat lease expires', () => {
    const project = setup();
    const first = new ConcurrencyLock();
    const second = new ConcurrencyLock();
    const start = Date.now();

    expect(first.reserve(project, 'run-old', start).acquired).toBe(true);
    expect(second.reserve(project, 'run-new', start + LOCK_TTL_MS + 1)).toMatchObject({
      acquired: true,
      stale_owner: 'run-old',
    });
    expect(first.release(project, 'run-old')).toBe(false);
    expect(second.release(project, 'run-new')).toBe(true);
  });

  it('rejects a lease database symlink that escapes dataRoot', () => {
    const project = setup();
    const outside = path.join(os.tmpdir(), `lmi-outside-${Date.now()}.sqlite`);
    fs.writeFileSync(outside, 'sentinel');
    fs.symlinkSync(outside, path.join(root!, '.indexer-leases.sqlite'));

    expect(() => new ConcurrencyLock().reserve(project, 'run-1')).toThrow(/regular file inside/);
    expect(fs.readFileSync(outside, 'utf8')).toBe('sentinel');
    fs.rmSync(outside, { force: true });
  });
});
