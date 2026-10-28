import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { doctorIndex } from '../src/health/doctor.js';
import { SCHEMA_VERSION } from '../src/constants.js';
import { LanceReader } from '../src/storage/LanceReader.js';
import { SqliteReader } from '../src/storage/SqliteReader.js';
import { seedLanceDb, seedSqlite, slugify, type SeedChunk } from './fixtures.js';

let dataRoot: string;
let projectDir: string;
let filePath: string;

const CHUNKS = (): SeedChunk[] => [
  {
    chunk_id: 'd1',
    file_path: filePath,
    start_line: 1,
    end_line: 5,
    text: 'export function doctorProbe() {}',
    vector: [1, 0, 0, 0, 0, 0, 0, 0],
  },
];

beforeAll(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), 'lms-doctor-'));
  projectDir = join(dataRoot, 'repo');
  filePath = join(projectDir, 'src', 'a.ts');
  await mkdir(join(projectDir, 'src'), { recursive: true });
  await writeFile(filePath, 'export function doctorProbe() {}');

  process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = dataRoot;
  await seedLanceDb(dataRoot, projectDir, CHUNKS(), true);
  seedSqlite(dataRoot, projectDir, CHUNKS());
});

afterAll(async () => {
  await rm(dataRoot, { recursive: true, force: true });
});

describe('doctorIndex', () => {
  it('reports healthy for a consistent seeded index', async () => {
    const lance = await LanceReader.open(projectDir);
    const sqlite = SqliteReader.open(projectDir);
    const result = await doctorIndex({ projectPath: projectDir, lance, sqlite });

    expect(result.healthy).toBe(true);
    expect(result.checks.length).toBeGreaterThanOrEqual(7);
    expect(result.issues.filter((i) => i.status === 'error')).toHaveLength(0);
    expect(result.checks.some((c) => c.name === 'schema_version' && c.status === 'healthy')).toBe(true);
    expect(result.checks.some((c) => c.name === 'fts_index' && c.status === 'healthy')).toBe(true);
  });

  it('detects schema version mismatch in SQLite', async () => {
    const dbPath = join(dataRoot, slugify(projectDir), 'state.db');
    const Database = (await import('better-sqlite3')).default;
    const db = new Database(dbPath);
    db.prepare(`UPDATE chunks_queue SET schema_version = 'unknown' WHERE chunk_id = 'd1'`).run();
    db.close();

    const lance = await LanceReader.open(projectDir);
    const sqlite = SqliteReader.open(projectDir);
    const result = await doctorIndex({ projectPath: projectDir, lance, sqlite });

    expect(result.healthy).toBe(false);
    expect(result.issues.some((i) => i.name === 'sqlite_schema_version')).toBe(true);
    sqlite?.close();
  });

  it('reports failed Lance queries as errors instead of empty successful checks', async () => {
    const sqlite = SqliteReader.open(projectDir);
    const lance = {
      count: async () => { throw new Error('corrupt Lance table'); },
      distinctSchemaVersions: async () => [SCHEMA_VERSION],
      queryRaw: async () => [],
      ftsSearch: async () => [],
      distinctFilePaths: async () => [],
      filterExistingChunkIds: async () => new Set<string>(),
      sampleChunkIds: async () => [],
    } as unknown as LanceReader;
    const result = await doctorIndex({ projectPath: projectDir, lance, sqlite });

    expect(result.healthy).toBe(false);
    expect(result.issues.some((issue) => issue.name === 'search_readiness' && issue.status === 'error')).toBe(true);
    expect(result.issues.some((issue) => issue.name === 'chunk_count' && issue.status === 'error')).toBe(true);
    sqlite?.close();
  });

  it('detects embedding provenance dimensions that disagree with the Lance table', async () => {
    const sqlite = SqliteReader.open(projectDir);
    const lance = {
      count: async () => 1,
      vectorDim: async () => 9,
      distinctSchemaVersions: async () => [SCHEMA_VERSION],
      queryRaw: async () => [],
      ftsSearch: async () => [],
      distinctFilePaths: async () => [],
      filterExistingChunkIds: async () => new Set<string>(),
      sampleChunkIds: async () => [],
    } as unknown as LanceReader;
    const result = await doctorIndex({ projectPath: projectDir, lance, sqlite });

    expect(result.healthy).toBe(false);
    expect(result.issues.some((issue) => issue.name === 'embedding_compatibility' && /does not match/.test(issue.message))).toBe(true);
    sqlite?.close();
  });

  it('treats blank and NULL schema versions as invalid SQLite rows', async () => {
    const sqlite = {
      distinctSchemaVersions: () => ['', 'null'],
      stats: () => ({
        vector_count: 0, last_ivf_rebuild_at: 0, indexed_files: 0,
        pending_chunks: 0, embedded_chunks: 0, last_indexed_at: null,
      }),
      countChunksWithText: () => 0,
    } as unknown as SqliteReader;
    const result = await doctorIndex({ projectPath: projectDir, lance: null, sqlite });
    const check = result.checks.find((entry) => entry.name === 'sqlite_schema_version');

    expect(result.healthy).toBe(false);
    expect(check?.status).toBe('error');
    expect(check?.details?.['sqlite_versions']).toEqual(['', 'null']);
  });
});
