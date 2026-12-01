import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  projectDataRootAt, resolveProjectIdentityAt, slugify, sqliteDbPath, lanceDbDir,
} from '@agent-forge/local-memory-shared';
import { validateProjectPath } from '../../src/tools/validatePath.js';
import { makeGetIndexingStatusTool } from '../../src/tools/getIndexingStatus.js';

const roots: string[] = [];

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-memory-paths-'));
  roots.push(root);
  return root;
}

function oldSlug(projectPath: string): string {
  return projectPath.replace(/^\/+/, '').replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 128);
}

function seedLegacyDb(root: string, name: string, owners: string[]): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'state.db');
  const db = new Database(dbPath);
  db.exec('CREATE TABLE project_state (project_path TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO project_state(project_path) VALUES (?)');
  for (const owner of owners) insert.run(owner);
  db.close();
  return dbPath;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('project storage paths', () => {
  it('rejects relative, NUL, and traversal paths at storage boundaries', () => {
    const root = tempRoot();
    for (const bad of ['relative/path', '/tmp/../escape', '/tmp/bad\0name']) {
      expect(() => projectDataRootAt(root, bad)).toThrow();
    }
    expect(() => slugify('/tmp/../escape')).toThrow();
  });

  it('uses the same identity for trailing slash aliases and separates slug collisions', () => {
    const root = tempRoot();
    expect(projectDataRootAt(root, '/audit/project/')).toBe(projectDataRootAt(root, '/audit/project'));
    expect(slugify('/audit/a/b')).not.toBe(slugify('/audit/a_b'));
    expect(slugify(`/audit/${'x'.repeat(200)}`)).not.toBe(slugify(`/audit/${'x'.repeat(199)}y`));
    expect(slugify('/audit/東京/данные')).not.toBe(slugify('/audit/東京/данные2'));
  });

  it('preserves a legacy database only when its sole owner matches the canonical path', () => {
    const root = tempRoot();
    const requested = '/work/project';
    const legacy = path.join(root, oldSlug(requested));
    seedLegacyDb(root, oldSlug(requested), ['/work/project/']);
    expect(projectDataRootAt(root, requested)).toBe(legacy);
    expect(resolveProjectIdentityAt(root, requested)).toBe('/work/project/');
    expect(resolveProjectIdentityAt(root, '/work/project/')).toBe('/work/project/');
  });

  it('rejects multiple raw legacy namespaces that canonicalize to the same project', () => {
    const root = tempRoot();
    const requested = '/work/project';
    const dbPath = seedLegacyDb(root, oldSlug(requested), [requested, `${requested}/`]);
    const before = fs.readFileSync(dbPath);
    expect(() => resolveProjectIdentityAt(root, requested)).toThrow(/Cannot safely determine ownership/);
    expect(fs.readFileSync(dbPath)).toEqual(before);
  });

  it('uses the hashed index identity when hashed and legacy storage coexist', () => {
    const root = tempRoot();
    const requested = '/work/project';
    seedLegacyDb(root, oldSlug(requested), [`${requested}/`]);
    const hashed = path.join(root, slugify(requested));
    seedLegacyDb(root, slugify(requested), [requested]);
    expect(projectDataRootAt(root, requested)).toBe(hashed);
    expect(resolveProjectIdentityAt(root, requested)).toBe(requested);
  });

  it('uses the verified legacy directory for both SQLite and LanceDB, then prefers a verified hashed directory', () => {
    const root = tempRoot();
    const requested = '/work/verified-project';
    const legacy = path.join(root, oldSlug(requested));
    seedLegacyDb(root, oldSlug(requested), [requested]);
    fs.mkdirSync(path.join(legacy, 'lancedb'));
    const oldRoot = process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
    process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = root;
    expect(sqliteDbPath(requested)).toBe(path.join(legacy, 'state.db'));
    expect(lanceDbDir(requested)).toBe(path.join(legacy, 'lancedb'));

    const hashed = path.join(root, slugify(requested));
    fs.mkdirSync(hashed);
    expect(sqliteDbPath(requested)).toBe(path.join(hashed, 'state.db'));
    expect(lanceDbDir(requested)).toBe(path.join(hashed, 'lancedb'));
    if (oldRoot === undefined) delete process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
    else process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = oldRoot;
  });

  it('uses the hashed directory when legacy storage belongs only to another project', () => {
    const root = tempRoot();
    const requested = '/audit/a_b';
    seedLegacyDb(root, oldSlug(requested), ['/audit/a/b']);
    expect(projectDataRootAt(root, requested)).toBe(path.join(root, slugify(requested)));
  });

  it('fails explicitly and leaves legacy storage untouched when ownership is ambiguous', () => {
    const root = tempRoot();
    const requested = '/audit/a_b';
    const dbPath = seedLegacyDb(root, oldSlug(requested), [requested, '/audit/a/b']);
    const before = fs.readFileSync(dbPath);
    expect(() => projectDataRootAt(root, requested)).toThrow(/Cannot safely determine ownership/);
    expect(fs.readFileSync(dbPath)).toEqual(before);
  });

  it('rejects symlinked project storage and file paths that escape dataRoot', () => {
    const root = tempRoot();
    const outside = tempRoot();
    const requested = '/work/project';
    const projectDir = path.join(root, slugify(requested));
    fs.symlinkSync(outside, projectDir, 'dir');
    expect(() => projectDataRootAt(root, requested)).toThrow(/escapes configured dataRoot/);

    fs.unlinkSync(projectDir);
    fs.mkdirSync(projectDir);
    fs.writeFileSync(path.join(outside, 'state.db'), 'outside');
    fs.symlinkSync(path.join(outside, 'state.db'), path.join(projectDir, 'state.db'));
    const oldRoot = process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
    process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = root;
    expect(() => sqliteDbPath(requested)).toThrow(/escapes configured dataRoot/);
    if (oldRoot === undefined) delete process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
    else process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = oldRoot;
    expect(() => lanceDbDir('../bad')).toThrow();
  });

  it('validates project_path even when status lookup uses a run_id', async () => {
    let called = false;
    const tool = makeGetIndexingStatusTool({
      getStatus: async () => { called = true; throw new Error('should not be reached'); },
    } as never);
    const result = await tool.handler({ run_id: 'missing', project_path: '/tmp/../escape' });
    expect(called).toBe(false);
    expect(JSON.stringify(result)).toContain('PATH_TRAVERSAL');
    expect(validateProjectPath('/work/project/')).toBeNull();
  });
});
