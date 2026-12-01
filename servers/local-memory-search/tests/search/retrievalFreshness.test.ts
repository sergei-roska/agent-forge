import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { SearchEngine, type QueryEmbedderLike } from '../../src/search/SearchEngine.js';
import { sqliteDbPath } from '@agent-forge/local-memory-shared';
import { seedSqlite, slugify, type SeedChunk } from '../fixtures.js';

const PROJECT = '/virtual/retrieval-freshness';
const embedder: QueryEmbedderLike = {
  async embed() { return { vector: [1], backend: 'ollama' }; },
  async probe() { return { available: true, backend: 'ollama' }; },
};

function chunk(id: string, filePath: string, text: string): SeedChunk {
  return { chunk_id: id, file_path: filePath, start_line: 1, end_line: 2, text, vector: [1] };
}

function params(query: string, overrides: Record<string, unknown> = {}) {
  return {
    query, projectPath: PROJECT, alpha: 0, rrfK: 60, recencyWeight: 0,
    gapThreshold: 0, legs: 'keyword' as const, ...overrides,
  };
}

describe('retrieval fallback and storage freshness', () => {
  let dataRoot: string;
  let engine: SearchEngine;

  beforeEach(() => {
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lms-search-fresh-'));
    process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = dataRoot;
    engine = new SearchEngine(embedder);
  });

  afterEach(() => {
    engine.close();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  });

  it('applies metadata filters when LanceDB is unavailable', async () => {
    seedSqlite(dataRoot, PROJECT, [
      chunk('allowed', '/work/allowed/a.ts', 'needle appears here'),
      chunk('denied', '/work/denied/b.ts', 'needle appears there'),
    ]);

    const result = await engine.retrieve(params('needle', { filters: { path_prefix: '/work/allowed/' } }));
    expect(result.results.map((hit) => hit.row.chunk_id)).toEqual(['allowed']);
  });

  it('applies metadata filters when LanceDB FTS fails', async () => {
    seedSqlite(dataRoot, PROJECT, [
      chunk('allowed', '/work/allowed/a.ts', 'needle appears here'),
      chunk('denied', '/work/denied/b.ts', 'needle appears there'),
    ]);
    const brokenFts = {
      isCurrent: () => true,
      refresh: async () => undefined,
      revision: async () => 'generation:1',
      count: async () => 2,
      ftsSearch: async () => { throw new Error('FTS unavailable'); },
    };
    vi.spyOn(engine, 'lance').mockResolvedValue(brokenFts as never);

    const result = await engine.retrieve(params('needle', { filters: { path_prefix: '/work/allowed/' } }));
    expect(result.results.map((hit) => hit.row.chunk_id)).toEqual(['allowed']);
  });

  it('falls back to SQLite when LanceDB count or refresh fails', async () => {
    seedSqlite(dataRoot, PROJECT, [chunk('sqlite-hit', '/work/a.ts', 'needle result')]);
    const countFailure = {
      isCurrent: () => true,
      refresh: async () => undefined,
      revision: async () => 'generation:1',
      count: async () => { throw new Error('database is locked'); },
    };
    vi.spyOn(engine, 'lance').mockResolvedValue(countFailure as never);
    const counted = await engine.retrieve(params('needle'));
    expect(counted.results.map((hit) => hit.row.chunk_id)).toEqual(['sqlite-hit']);
    expect(counted.stats.warnings.some((warning) => warning.includes('lancedb_read_failed'))).toBe(true);

    vi.restoreAllMocks();
    vi.spyOn(engine, 'lance').mockRejectedValue(new Error('refresh failed'));
    const refreshed = await engine.retrieve(params('needle', { cacheBust: true }));
    expect(refreshed.results.map((hit) => hit.row.chunk_id)).toEqual(['sqlite-hit']);
    expect(refreshed.stats.warnings.some((warning) => warning.includes('lancedb_refresh_failed'))).toBe(true);
  });

  it('continues retrieval when SQLite revision probing fails', async () => {
    seedSqlite(dataRoot, PROJECT, [chunk('sqlite-hit', '/work/a.ts', 'needle result')]);
    const reader = engine.sqlite(PROJECT)!;
    vi.spyOn(reader, 'revisionToken').mockImplementation(() => { throw new Error('database is busy'); });

    const result = await engine.retrieve(params('needle'));
    expect(result.results.map((hit) => hit.row.chunk_id)).toEqual(['sqlite-hit']);
    expect(result.stats.warnings.some((warning) => warning.includes('sqlite_revision_unavailable'))).toBe(true);
  });

  it('reopens a replaced SQLite inode and invalidates results for the new generation', async () => {
    seedSqlite(dataRoot, PROJECT, [chunk('old', '/work/a.ts', 'generation marker old')]);
    const oldReader = engine.sqlite(PROJECT);
    const first = await engine.retrieve(params('marker'));
    expect(first.results.map((hit) => hit.row.chunk_id)).toEqual(['old']);

    fs.rmSync(sqliteDbPath(PROJECT));
    seedSqlite(dataRoot, PROJECT, [chunk('new', '/work/b.ts', 'generation marker new')]);
    const replacement = engine.sqlite(PROJECT);
    expect(replacement).not.toBe(oldReader);
    expect(replacement?.isCurrent()).toBe(true);

    const fresh = await engine.retrieve(params('marker'));
    expect(fresh.results.map((hit) => hit.row.chunk_id)).toEqual(['new']);
  });

  it('cache_bust drops cached storage handles before retrieving', async () => {
    seedSqlite(dataRoot, PROJECT, [chunk('old', '/work/a.ts', 'generation marker old')]);
    const oldReader = engine.sqlite(PROJECT);
    await engine.retrieve(params('marker'));
    const db = new Database(sqliteDbPath(PROJECT));
    db.prepare('UPDATE chunks_queue SET chunk_id = ?, raw_text = ? WHERE chunk_id = ?')
      .run('new', 'generation marker new', 'old');
    db.close();

    const fresh = await engine.retrieve(params('marker', { cacheBust: true }));
    expect(fresh.results.map((hit) => hit.row.chunk_id)).toEqual(['new']);
    expect(engine.sqlite(PROJECT)).not.toBe(oldReader);
    const afterBust = await engine.retrieve(params('marker'));
    expect(afterBust.results.map((hit) => hit.row.chunk_id)).toEqual(['new']);
  });

  it('drops a cached SQLite handle when legacy storage selection moves to a hashed path', async () => {
    seedSqlite(dataRoot, PROJECT, [chunk('legacy', '/work/a.ts', 'legacy marker')]);
    const hashedDir = path.join(dataRoot, slugify(PROJECT));
    const legacyDir = path.join(dataRoot, PROJECT.replace(/^\/+/, '').replace(/[^a-zA-Z0-9._-]/g, '_'));
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.copyFileSync(path.join(hashedDir, 'state.db'), path.join(legacyDir, 'state.db'));
    fs.rmSync(hashedDir, { recursive: true, force: true });

    const legacyDbPath = sqliteDbPath(PROJECT);
    expect(legacyDbPath).toBe(path.join(legacyDir, 'state.db'));
    const cachedReader = engine.sqlite(PROJECT);
    expect(cachedReader).not.toBeNull();

    fs.mkdirSync(hashedDir, { recursive: true });
    expect(sqliteDbPath(PROJECT)).toBe(path.join(hashedDir, 'state.db'));
    expect(engine.sqlite(PROJECT)).toBeNull();
    expect(cachedReader?.isCurrent(PROJECT)).toBe(false);
  });

  it('returns Russian and Greek keyword fallback matches', async () => {
    seedSqlite(dataRoot, PROJECT, [
      chunk('russian', '/work/ru.ts', 'поиск ошибок в индексе'),
      chunk('greek', '/work/el.ts', 'αναζήτηση λαθών ευρετηρίου'),
    ]);

    const russian = await engine.retrieve(params('поиск ошибок'));
    const greek = await engine.retrieve(params('αναζήτηση λαθών'));
    expect(russian.results.map((hit) => hit.row.chunk_id)).toEqual(['russian']);
    expect(greek.results.map((hit) => hit.row.chunk_id)).toEqual(['greek']);
  });

  it('uses filtered SQLite keyword results for pending chunks absent from LanceDB', async () => {
    seedSqlite(dataRoot, PROJECT, [
      chunk('pending-hit', '/work/allowed/a.ts', 'needle pending result'),
      chunk('filtered-out', '/work/denied/b.ts', 'needle pending result'),
    ]);
    const db = new Database(sqliteDbPath(PROJECT));
    db.prepare("UPDATE chunks_queue SET embedding_status = 'pending'").run();
    db.close();
    const count = async (where: string) => {
      if (where.includes('file_path LIKE')) return 0;
      return 100;
    };
    const lance = {
      isCurrent: () => true,
      refresh: async () => undefined,
      revision: async () => 'generation:1',
      count,
      distinctSchemaVersions: async () => ['1.0'],
    };
    vi.spyOn(engine, 'lance').mockResolvedValue(lance as never);

    const result = await engine.retrieve(params('needle', { filters: { path_prefix: '/work/allowed/' } }));
    expect(result.results.map((hit) => hit.row.chunk_id)).toEqual(['pending-hit']);
    expect(result.stats.mode).toBe('sqlite_fallback');
    expect(result.stats.warnings.some((warning) => warning.includes('sqlite_keyword_fallback'))).toBe(true);
    expect(result.stats.warnings.some((warning) => warning.startsWith('schema_version_mismatch'))).toBe(false);
  });

  it('measures schema compatibility independently from metadata filters', async () => {
    seedSqlite(dataRoot, PROJECT, [chunk('filtered-hit', '/work/allowed/a.ts', 'needle result')]);
    const count = async (where: string) => where.includes('file_path LIKE') ? 1 : 100;
    const lance = {
      isCurrent: () => true,
      refresh: async () => undefined,
      revision: async () => 'generation:1',
      count,
      distinctSchemaVersions: async () => ['1.0'],
      ftsSearch: async () => [],
    };
    vi.spyOn(engine, 'lance').mockResolvedValue(lance as never);

    const result = await engine.retrieve(params('needle', { filters: { path_prefix: '/work/allowed/' } }));
    expect(result.stats.warnings.some((warning) => warning.startsWith('schema_version_mismatch'))).toBe(false);
  });
});
