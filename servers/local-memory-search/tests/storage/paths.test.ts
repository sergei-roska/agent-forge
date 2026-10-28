import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { resolveProjectPath } from '../../src/config.js';
import { projectDataRootAt, resolveProjectIdentityAt, slugify } from '../../src/storage/paths.js';
import { slugify as indexerSlugify } from '../../../local-memory-indexer/src/storage/paths.js';

const roots: string[] = [];

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-memory-search-paths-'));
  roots.push(root);
  return root;
}

function oldSlug(projectPath: string): string {
  return projectPath.replace(/^\/+/, '').replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 128);
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('shared project storage paths', () => {
  it('uses the indexer identity for canonical paths, including trailing slash aliases', () => {
    for (const project of ['/work/project', '/audit/a/b', '/unicode/東京/данные', `/long/${'x'.repeat(180)}`]) {
      expect(slugify(project)).toBe(indexerSlugify(project));
    }
    expect(slugify('/work/project/')).toBe(slugify('/work/project'));
  });

  it('requires explicit repair when a legacy directory exists without provable SQLite ownership', () => {
    const root = tempRoot();
    const project = '/legacy/project';
    const legacy = path.join(root, oldSlug(project));
    fs.mkdirSync(legacy, { recursive: true });
    const db = new Database(path.join(legacy, 'state.db'));
    db.exec('CREATE TABLE empty_owner (project_path TEXT NOT NULL)');
    db.close();
    expect(() => projectDataRootAt(root, project)).toThrow(/Cannot safely determine ownership/);
  });

  it('returns the one stored legacy namespace for either canonical or trailing-slash requests', () => {
    const root = tempRoot();
    const project = '/legacy/project';
    const legacy = path.join(root, oldSlug(project));
    fs.mkdirSync(legacy, { recursive: true });
    const db = new Database(path.join(legacy, 'state.db'));
    db.exec('CREATE TABLE project_state (project_path TEXT NOT NULL)');
    db.prepare('INSERT INTO project_state(project_path) VALUES (?)').run(`${project}/`);
    db.close();

    expect(resolveProjectIdentityAt(root, project)).toBe(`${project}/`);
    expect(resolveProjectIdentityAt(root, `${project}/`)).toBe(`${project}/`);

    const previousRoot = process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
    process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = root;
    try {
      expect(resolveProjectPath(project)).toBe(`${project}/`);
      expect(resolveProjectPath(`${project}/`)).toBe(`${project}/`);
    } finally {
      if (previousRoot === undefined) delete process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
      else process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = previousRoot;
    }
  });

  it('rejects distinct raw namespaces with the same canonical path', () => {
    const root = tempRoot();
    const project = '/legacy/project';
    const legacy = path.join(root, oldSlug(project));
    fs.mkdirSync(legacy, { recursive: true });
    const dbPath = path.join(legacy, 'state.db');
    const db = new Database(dbPath);
    db.exec('CREATE TABLE project_state (project_path TEXT NOT NULL)');
    const insert = db.prepare('INSERT INTO project_state(project_path) VALUES (?)');
    insert.run(project);
    insert.run(`${project}/`);
    db.close();
    const before = fs.readFileSync(dbPath);

    expect(() => resolveProjectIdentityAt(root, project)).toThrow(/Cannot safely determine ownership/);
    expect(fs.readFileSync(dbPath)).toEqual(before);
  });

  it('rejects a project directory symlink that resolves outside dataRoot', () => {
    const root = tempRoot();
    const outside = tempRoot();
    const project = '/work/project';
    fs.symlinkSync(outside, path.join(root, slugify(project)), 'dir');
    expect(() => projectDataRootAt(root, project)).toThrow(/escapes configured dataRoot/);
  });
});
