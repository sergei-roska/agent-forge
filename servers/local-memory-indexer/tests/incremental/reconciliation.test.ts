import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { FingerprintDiffer } from '../../src/indexer/scanner/FingerprintDiffer.js';
import { FingerprintsRepo } from '../../src/storage/repositories/FingerprintsRepo.js';
import { ChunksQueueRepo } from '../../src/storage/repositories/ChunksQueueRepo.js';
import { openDb } from '../../src/storage/sqlite.js';
import { openChunksTable, openExistingChunksTable } from '../../src/storage/lancedb.js';
import { reconcileIndex } from '../../src/indexer/IndexReconciler.js';
import { SCHEMA_VERSION } from '../../src/constants.js';

const DATA_ROOT_ENV = 'LOCAL_VECTOR_SEARCH_DATA_ROOT';

function fileRecord(filePath: string) {
  const stat = fs.statSync(filePath, { bigint: true });
  return { file_path: filePath, size_bytes: Number(stat.size), mtime_ns: stat.mtimeNs };
}

function chunk(chunkId: string, projectPath: string, filePath: string, status: string) {
  const now = Date.now();
  return {
    chunk_id: chunkId, project_path: projectPath, file_path: filePath,
    start_line: 1, end_line: 1, raw_text: `text-${chunkId}`, content_hash: `hash-${chunkId}`,
    embedding_status: status, priority: 1, created_at: now, updated_at: now,
    schema_version: SCHEMA_VERSION,
  };
}

async function addVector(table: Awaited<ReturnType<typeof openChunksTable>>, id: string, projectPath: string, filePath: string) {
  await table.add([{
    chunk_id: id, project_path: projectPath, file_path: filePath,
    start_line: 1, end_line: 1, text: `text-${id}`, raw_text: `text-${id}`,
    vector: [0.1, 0.2, 0.3], language: 'ts', node_type: 'function',
    class_name: null, function_name: null, symbol_path: null, content_hash: `hash-${id}`,
    mtime_ns: 1n, last_commit_hash: null, tags: [], summary: null,
    schema_version: SCHEMA_VERSION, indexed_at: BigInt(Date.now()),
  }]);
}

describe('incremental index reconciliation', () => {
  let projectDir: string;
  let dataRoot: string;
  let originalDataRoot: string | undefined;
  let db: Database.Database;
  let fps: FingerprintsRepo;
  let queue: ChunksQueueRepo;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-reconcile-project-'));
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-reconcile-data-'));
    originalDataRoot = process.env[DATA_ROOT_ENV];
    process.env[DATA_ROOT_ENV] = dataRoot;
    db = openDb(projectDir);
    fps = new FingerprintsRepo(db);
    queue = new ChunksQueueRepo(db);
  });

  afterEach(() => {
    db.close();
    if (originalDataRoot === undefined) delete process.env[DATA_ROOT_ENV];
    else process.env[DATA_ROOT_ENV] = originalDataRoot;
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(dataRoot, { recursive: true, force: true });
  });

  it('keeps prior vectors through parse failure, then removes old vectors after successful rechunking idempotently', async () => {
    const file = path.join(projectDir, 'source.ts');
    fs.writeFileSync(file, 'export const before = 1;');
    const differ = new FingerprintDiffer(db, projectDir);
    await differ.diff([fileRecord(file)]);
    fps.updateStatus(projectDir, file, 'parsed');
    const table = await openChunksTable(projectDir, 3);
    queue.insertBatch([chunk('old-vector', projectDir, file, 'embedded')]);
    await addVector(table, 'old-vector', projectDir, file);

    await new Promise((resolve) => setTimeout(resolve, 5));
    fs.writeFileSync(file, 'export const after = 2;');
    await differ.diff([fileRecord(file)]);
    await reconcileIndex(projectDir, db);
    expect(await (await openExistingChunksTable(projectDir))!.query().where(`chunk_id = 'old-vector'`).toArray()).toHaveLength(1);
    expect(queue.getStale(projectDir)).toHaveLength(1);

    // Successful dispatch is the gate that permits replacement cleanup.
    fps.updateStatus(projectDir, file, 'parsed');
    queue.insertBatch([chunk('new-vector', projectDir, file, 'pending')]);
    await addVector(table, 'new-vector', projectDir, file);
    await reconcileIndex(projectDir, db);
    await reconcileIndex(projectDir, db);

    expect(await (await openExistingChunksTable(projectDir))!.query().where(`project_path = '${projectDir.replaceAll("'", "''")}'`).toArray()).toHaveLength(1);
    expect(queue.countAll(projectDir)).toBe(1);
    expect(queue.getStale(projectDir)).toHaveLength(0);
  });

  it('removes deleted or renamed paths and their LanceDB vectors', async () => {
    const oldPath = path.join(projectDir, 'old.ts');
    const newPath = path.join(projectDir, 'renamed.ts');
    fs.writeFileSync(oldPath, 'export const oldName = 1;');
    const differ = new FingerprintDiffer(db, projectDir);
    await differ.diff([fileRecord(oldPath)]);
    fps.updateStatus(projectDir, oldPath, 'parsed');
    const table = await openChunksTable(projectDir, 3);
    queue.insertBatch([chunk('renamed-vector', projectDir, oldPath, 'embedded')]);
    await addVector(table, 'renamed-vector', projectDir, oldPath);

    fs.renameSync(oldPath, newPath);
    await differ.diff([fileRecord(newPath)]);
    await reconcileIndex(projectDir, db);

    expect(fps.getByPath(projectDir, oldPath)).toBeUndefined();
    expect(fps.getByPath(projectDir, newPath)?.status).toBe('pending_parse');
    expect(await (await openExistingChunksTable(projectDir))!.query().toArray()).toHaveLength(0);
  });

  it('preserves vectors outside a partial scan and removes newly excluded files', async () => {
    const selected = path.join(projectDir, 'selected.ts');
    const other = path.join(projectDir, 'other.ts');
    fs.writeFileSync(selected, 'export const selected = 1;');
    fs.writeFileSync(other, 'export const other = 1;');
    const differ = new FingerprintDiffer(db, projectDir);
    await differ.diff([fileRecord(selected), fileRecord(other)]);
    fps.updateStatus(projectDir, selected, 'parsed');
    fps.updateStatus(projectDir, other, 'parsed');
    const table = await openChunksTable(projectDir, 3);
    queue.insertBatch([
      chunk('selected-vector', projectDir, selected, 'embedded'),
      chunk('other-vector', projectDir, other, 'embedded'),
    ]);
    await addVector(table, 'selected-vector', projectDir, selected);
    await addVector(table, 'other-vector', projectDir, other);

    await differ.diff([fileRecord(selected)], false, { includeGlobs: ['selected.ts'] });
    await reconcileIndex(projectDir, db);
    expect(await (await openExistingChunksTable(projectDir))!.query().toArray()).toHaveLength(2);
    expect(fps.getByPath(projectDir, other)?.status).toBe('parsed');

    await differ.diff([fileRecord(selected)], false, { excludeGlobs: ['other.ts'] });
    await reconcileIndex(projectDir, db);
    const remaining = await (await openExistingChunksTable(projectDir))!.query().toArray();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.['chunk_id']).toBe('selected-vector');
    expect(fps.getByPath(projectDir, other)).toBeUndefined();
  });

  it('does not let pending stale rows starve deletion cleanup and removes empty-file graph nodes', async () => {
    const pendingPath = path.join(projectDir, 'pending.ts');
    const deletedPath = path.join(projectDir, 'deleted-empty.ts');
    const now = Date.now();
    fps.upsert({
      project_path: projectDir, file_path: pendingPath, size_bytes: 1, mtime_ns: 1,
      content_hash_sha256: 'pending-hash', status: 'pending_parse', retry_count: 1,
      last_indexed_at: now, schema_version: SCHEMA_VERSION,
    });
    fps.upsert({
      project_path: projectDir, file_path: deletedPath, size_bytes: 0, mtime_ns: 1,
      content_hash_sha256: 'deleted-hash', status: 'deleted', retry_count: 0,
      last_indexed_at: now, schema_version: SCHEMA_VERSION,
    });
    queue.insertBatch([
      ...Array.from({ length: 501 }, (_, i) => chunk(`pending-${i}`, projectDir, pendingPath, 'stale')),
      chunk('deleted-no-chunk', projectDir, deletedPath, 'stale'),
    ]);
    db.prepare(
      `INSERT INTO graph_nodes
       (node_id, project_path, file_path, symbol_name, symbol_type, symbol_path, chunk_id, start_line, end_line)
       VALUES ('deleted-node', ?, ?, 'empty', 'function', 'empty', NULL, 1, 1)`,
    ).run(projectDir, deletedPath);

    await reconcileIndex(projectDir, db);

    expect(queue.countAll(projectDir)).toBe(501);
    expect(fps.getByPath(projectDir, deletedPath)).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM graph_nodes WHERE node_id = ?').get('deleted-node')).toMatchObject({ n: 0 });
  });
});
