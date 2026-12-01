import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../../src/storage/sqlite.js';
import { ChunksQueueRepo } from '../../src/storage/repositories/ChunksQueueRepo.js';
import { IndexerDoctor } from '../../src/health/doctor.js';
import { SCHEMA_VERSION } from '../../src/constants.js';
import { lanceDbDir } from '@agent-forge/local-memory-shared';
import type Database from 'better-sqlite3';

describe('IndexerDoctor', () => {
  let projectDir: string;
  let dataRoot: string;
  let previousDataRoot: string | undefined;
  let db: Database.Database;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-doctor-'));
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-doctor-data-'));
    previousDataRoot = process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
    process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = dataRoot;
    db = openDb(projectDir);
  });

  afterEach(() => {
    try { db.close(); } catch { /* noop */ }
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(dataRoot, { recursive: true, force: true });
    if (previousDataRoot === undefined) delete process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
    else process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = previousDataRoot;
  });

  it('auto-fixes bad schema_version in SQLite', async () => {
    const now = Date.now();
    db.prepare(
      `INSERT INTO chunks_queue
        (chunk_id, project_path, file_path, raw_text, embedding_status, priority, created_at, updated_at, schema_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('c1', projectDir, `${projectDir}/a.ts`, 'code', 'embedded', 1, now, now, 'unknown');

    const doctor = new IndexerDoctor(db);
    const result = await doctor.run(projectDir, true);

    expect(result.auto_fixed.some((f) => f.name === 'sqlite_schema_version')).toBe(true);

    const row = db.prepare('SELECT schema_version, embedding_status FROM chunks_queue WHERE chunk_id = ?').get('c1') as {
      schema_version: string;
      embedding_status: string;
    };
    expect(row.schema_version).toBe(SCHEMA_VERSION);
    expect(row.embedding_status).toBe('pending');
  });

  it('auto-fixes pending queue chunks to pending', async () => {
    const chunks = new ChunksQueueRepo(db);
    const now = Date.now();
    chunks.insertBatch([{
      chunk_id: 'c1',
      project_path: projectDir,
      file_path: `${projectDir}/a.ts`,
      raw_text: 'code',
      embedding_status: 'error',
      priority: 1,
      created_at: now,
      updated_at: now,
      schema_version: SCHEMA_VERSION,
    }]);

    const doctor = new IndexerDoctor(db);
    const result = await doctor.run(projectDir, true);

    expect(result.auto_fixed.some((f) => f.name === 'pending_queue')).toBe(true);
    expect(chunks.countPending(projectDir)).toBe(1);
  });

  it('reports queue health with errored chunks', async () => {
    const chunks = new ChunksQueueRepo(db);
    const now = Date.now();
    chunks.insertBatch([{
      chunk_id: 'c2',
      project_path: projectDir,
      file_path: `${projectDir}/b.ts`,
      raw_text: 'x',
      embedding_status: 'error',
      priority: 1,
      created_at: now,
      updated_at: now,
      schema_version: SCHEMA_VERSION,
    }]);

    const doctor = new IndexerDoctor(db);
    const before = await doctor.run(projectDir, false);
    expect(before.issues.some((i) => i.name === 'pending_queue')).toBe(true);

    const after = await doctor.run(projectDir, true);
    expect(after.auto_fixed.some((f) => f.name === 'pending_queue')).toBe(true);
    expect(chunks.countPending(projectDir)).toBe(1);
  });

  it('diagnoses a project without creating its LanceDB table', async () => {
    await new IndexerDoctor(db).run(projectDir, false);
    expect(fs.existsSync(lanceDbDir(projectDir))).toBe(false);
  });

  it('leaves unsupported SQLite schema versions unresolved', async () => {
    const now = Date.now();
    db.prepare(
      `INSERT INTO chunks_queue
        (chunk_id, project_path, file_path, raw_text, embedding_status, priority, created_at, updated_at, schema_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('legacy-version', projectDir, `${projectDir}/a.ts`, 'code', 'embedded', 1, now, now, '0.9');

    const result = await new IndexerDoctor(db).run(projectDir, true);
    expect(result.healthy).toBe(false);
    expect(result.issues.some((issue) => issue.name === 'sqlite_schema_version')).toBe(true);
    expect(result.auto_fixed.some((check) => check.name === 'sqlite_schema_version')).toBe(false);
    expect((db.prepare('SELECT schema_version FROM chunks_queue WHERE chunk_id = ?').get('legacy-version') as { schema_version: string }).schema_version).toBe('0.9');
  });

  it('repairs all missing vectors when more than the display sample are absent', async () => {
    const { openChunksTable } = await import('../../src/storage/lancedb.js');
    const table = await openChunksTable(projectDir, 8);
    const now = Date.now();
    const ids = Array.from({ length: 17 }, (_, i) => `missing-${i}`);
    for (const id of ids) {
      db.prepare(
        `INSERT INTO chunks_queue
          (chunk_id, project_path, file_path, raw_text, embedding_status, priority, created_at, updated_at, schema_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, projectDir, `${projectDir}/${id}.ts`, 'code', 'embedded', 1, now, now, SCHEMA_VERSION);
    }

    const before = await new IndexerDoctor(db).run(projectDir, false);
    const consistency = before.issues.find((issue) => issue.name === 'vector_consistency');
    expect((consistency?.details?.missing_vectors as string[])).toHaveLength(17);
    expect((consistency?.details?.missing_vectors_sample as string[])).toHaveLength(10);

    const after = await new IndexerDoctor(db).run(projectDir, true);
    expect(after.issues.some((issue) => issue.name === 'vector_consistency')).toBe(false);
    expect(after.auto_fixed.some((check) => check.name === 'vector_consistency')).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS n FROM chunks_queue WHERE project_path = ? AND embedding_status = 'pending'").get(projectDir)).toMatchObject({ n: 17 });
    expect(await table.countRows()).toBe(0);
  });

  it('repairs every stale file beyond the display sample and rechecks the table', async () => {
    const { openChunksTable, openExistingChunksTable } = await import('../../src/storage/lancedb.js');
    const table = await openChunksTable(projectDir, 8);
    const now = Date.now();
    const files = Array.from({ length: 25 }, (_, i) => `${projectDir}/removed-${i}.ts`);
    await table.add(files.map((file, i) => ({
      chunk_id: `stale-${i}`,
      project_path: projectDir,
      file_path: file,
      vector: Array(8).fill(0),
      schema_version: SCHEMA_VERSION,
      indexed_at: now,
    })));
    const before = await new IndexerDoctor(db).run(projectDir, false);
    const stale = before.issues.find((issue) => issue.name === 'stale_chunks');
    expect((stale?.details?.stale_files as string[])).toHaveLength(25);
    expect((stale?.details?.stale_files_sample as string[])).toHaveLength(20);

    const after = await new IndexerDoctor(db).run(projectDir, true);
    expect(after.issues.some((issue) => issue.name === 'stale_chunks')).toBe(false);
    expect(after.auto_fixed.some((check) => check.name === 'stale_chunks')).toBe(true);
    expect(await (await openExistingChunksTable(projectDir))?.countRows()).toBe(0);
  });
});
