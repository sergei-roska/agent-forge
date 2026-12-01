import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteReader } from '../../src/storage/SqliteReader.js';
import { sqliteDbPath } from '@agent-forge/local-memory-shared';

describe('SQLite keyword fallback', () => {
  let dataRoot: string | undefined;
  let originalDataRoot: string | undefined;
  let reader: SqliteReader | null = null;

  afterEach(() => {
    reader?.close();
    reader = null;
    if (dataRoot) fs.rmSync(dataRoot, { recursive: true, force: true });
    dataRoot = undefined;
    if (originalDataRoot === undefined) delete process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
    else process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = originalDataRoot;
  });

  function openFixture(): { project: string; db: Database.Database } {
    originalDataRoot = process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lms-sqlite-fallback-'));
    process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = dataRoot;
    const project = '/virtual/filter-project';
    const dbPath = sqliteDbPath(project);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE chunks_queue (
        chunk_id TEXT PRIMARY KEY, project_path TEXT NOT NULL, file_path TEXT NOT NULL,
        start_line INTEGER, end_line INTEGER, raw_text TEXT, enriched_text TEXT,
        content_hash TEXT, ast_metadata TEXT, embedding_status TEXT, priority INTEGER,
        retry_count INTEGER, created_at INTEGER, updated_at INTEGER, schema_version TEXT NOT NULL
      );
      CREATE TABLE file_fingerprints (
        project_path TEXT, file_path TEXT, mtime_ns INTEGER, schema_version TEXT,
        UNIQUE(project_path, file_path)
      );
      CREATE TABLE index_stats (
        project_path TEXT PRIMARY KEY, vector_count INTEGER, last_ivf_rebuild_at INTEGER
      );
      CREATE TABLE graph_nodes (
        node_id TEXT PRIMARY KEY, project_path TEXT, file_path TEXT, symbol_name TEXT,
        symbol_type TEXT, symbol_path TEXT, chunk_id TEXT, start_line INTEGER, end_line INTEGER
      );
      CREATE TABLE graph_edges (
        edge_id TEXT PRIMARY KEY, project_path TEXT, source_node_id TEXT,
        target_node_name TEXT, target_node_id TEXT, relationship_type TEXT
      );
    `);
    return { project, db };
  }

  it('applies metadata filters before ranking and excludes stale or foreign rows', () => {
    const { project, db } = openFixture();
    const insert = db.prepare(`INSERT INTO chunks_queue
      (chunk_id, project_path, file_path, raw_text, enriched_text, ast_metadata, embedding_status, created_at, schema_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const seed = (id: string, options: {
      project?: string; file?: string; status?: string; schema?: string; ast?: object; enriched?: string;
    } = {}) => {
      const file = options.file ?? '/virtual/filter-project/src_/module.ts';
      insert.run(id, options.project ?? project, file, 'needle appears here', options.enriched ?? '[TAGS]\nsearch, graph\n[CODE]\nneedle',
        JSON.stringify(options.ast ?? { language: 'typescript', function_name: 'find_item', class_name: 'GraphIndex' }),
        options.status ?? 'embedded', Date.now(), options.schema ?? '1.0');
      db.prepare('INSERT OR REPLACE INTO file_fingerprints VALUES (?, ?, ?, ?)')
        .run(options.project ?? project, file, 2_000_000_000, options.schema ?? '1.0');
    };
    seed('allowed');
    seed('pending', { status: 'pending' });
    seed('error', { status: 'error' });
    seed('stale', { status: 'stale' });
    seed('superseded', { status: 'superseded' });
    seed('wrong-path', { file: '/virtual/filter-project/srcX/module.ts' });
    seed('wrong-extension', { file: '/virtual/filter-project/src_/module.js' });
    seed('wrong-language', { ast: { language: 'python', function_name: 'find_item', class_name: 'GraphIndex' } });
    seed('wrong-tags', { enriched: '[TAGS]\nother\n[CODE]\nneedle' });
    seed('old-schema', { schema: '0.9', file: '/virtual/filter-project/old/schema.ts' });
    db.close();
    reader = SqliteReader.open(project);
    expect(reader).not.toBeNull();
    const secondDb = new Database(sqliteDbPath(project));
    secondDb.prepare(`INSERT INTO chunks_queue
      (chunk_id, project_path, file_path, raw_text, enriched_text, ast_metadata, embedding_status, created_at, schema_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run('other-project', '/virtual/other-project', '/virtual/filter-project/src_/module.ts', 'needle appears here',
      '[TAGS]\nsearch, graph\n[CODE]\nneedle', JSON.stringify({ language: 'typescript', function_name: 'find_item', class_name: 'GraphIndex' }),
      'embedded', Date.now(), '1.0');
    secondDb.prepare('INSERT OR REPLACE INTO file_fingerprints VALUES (?, ?, ?, ?)')
      .run('/virtual/other-project', '/virtual/filter-project/src_/module.ts', 2_000_000_000, '1.0');
    secondDb.close();

    const fullWithoutTags = reader!.ftsFallback(project, ['needle'], 100, {
      language: 'typescript', file_extensions: ['ts'], path_prefix: '/virtual/filter-project/src_/',
      updated_after: new Date(1_000).toISOString(), function_name: 'find_item',
      class_name: 'GraphIndex',
    });
    expect(fullWithoutTags.map((hit) => hit.row.chunk_id).sort()).toEqual(['allowed', 'error', 'pending', 'wrong-tags']);
    const hits = reader!.ftsFallback(project, ['needle'], 100, {
      language: 'typescript', file_extensions: ['ts'], path_prefix: '/virtual/filter-project/src_/',
      updated_after: new Date(1_000).toISOString(), function_name: 'find_item',
      class_name: 'GraphIndex', tags: ['graph'],
    });
    expect(hits.map((hit) => hit.row.chunk_id).sort()).toEqual(['allowed', 'error', 'pending']);
    expect(reader!.getChunkById(project, 'stale')).toBeNull();
    expect(reader!.chunksForFile(project, '/virtual/filter-project/src_/module.ts').map((row) => row.chunk_id).sort())
      .toEqual(['allowed', 'error', 'pending', 'wrong-language', 'wrong-tags']);
    expect(reader!.countChunksWithText(project)).toBe(7);
    expect(reader!.ftsFallback(project, ['needle'], 100, { last_commit_hash: 'abc123' })).toEqual([]);
  });

  it('matches Unicode query terms in queue text', () => {
    const { project, db } = openFixture();
    db.prepare(`INSERT INTO chunks_queue
      (chunk_id, project_path, file_path, raw_text, ast_metadata, embedding_status, schema_version)
      VALUES ('unicode', ?, '/virtual/filter-project/src/поиск.ts', 'поиск ошибок в графе', '{}', 'pending', '1.0')`).run(project);
    db.prepare(`INSERT INTO chunks_queue
      (chunk_id, project_path, file_path, raw_text, ast_metadata, embedding_status, schema_version)
      VALUES ('unicode-upper', ?, '/virtual/filter-project/src/UPPER.ts', 'ПОИСК ОШИБОК В ГРАФЕ', '{}', 'pending', '1.0')`).run(project);
    db.close();
    reader = SqliteReader.open(project);
    expect(reader!.ftsFallback(project, ['ошибок'], 5).map((hit) => hit.row.chunk_id).sort())
      .toEqual(['unicode', 'unicode-upper']);
  });

  it('detects deletion and replacement of its open database file', () => {
    const { project, db } = openFixture();
    db.close();
    reader = SqliteReader.open(project);
    const dbPath = sqliteDbPath(project);
    expect(reader!.isCurrent()).toBe(true);
    expect(reader!.isCurrent('/virtual/another-project')).toBe(false);
    fs.renameSync(dbPath, `${dbPath}.old`);
    fs.writeFileSync(dbPath, 'replacement');
    expect(reader!.isCurrent()).toBe(false);
  });

  it('changes its revision token after a commit from another connection', () => {
    const { project, db } = openFixture();
    reader = SqliteReader.open(project);
    const revision = reader!.revisionToken();
    db.prepare(`INSERT INTO chunks_queue
      (chunk_id, project_path, file_path, raw_text, ast_metadata, embedding_status, schema_version)
      VALUES ('external', ?, '/virtual/filter-project/src/external.ts', 'external commit', '{}', 'pending', '1.0')`).run(project);
    expect(reader!.revisionToken()).not.toBe(revision);
    db.close();
  });
});
