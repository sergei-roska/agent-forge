import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const mocks = vi.hoisted(() => ({
  computeFingerprint: vi.fn(),
  parseDocument: vi.fn(),
  openExistingChunksTable: vi.fn(),
  scanProject: vi.fn(),
}));

vi.mock('../../src/identity/fingerprint.js', () => ({
  computeFingerprint: (...args: unknown[]) => mocks.computeFingerprint(...args),
  fingerprintChanged: vi.fn(),
}));
vi.mock('../../src/indexer/chunking/DocumentParser.js', () => ({
  parseDocument: (...args: unknown[]) => mocks.parseDocument(...args),
}));
vi.mock('../../src/storage/lancedb.js', () => ({
  CHUNKS_TABLE: 'chunks',
  openChunksTable: vi.fn(),
  openExistingChunksTable: (...args: unknown[]) => mocks.openExistingChunksTable(...args),
  readExistingChunksTable: vi.fn(),
  assertSchemaVersion: vi.fn(),
}));
vi.mock('../../src/indexer/scanner/FileScanner.js', () => ({
  scanProject: (...args: unknown[]) => mocks.scanProject(...args),
}));

import { LeaseLostError } from '../../src/errors/codes.js';
import { LOCK_TTL_MS, SCHEMA_VERSION } from '../../src/constants.js';
import { IndexerDoctor } from '../../src/health/doctor.js';
import { ChunkerDispatcher } from '../../src/indexer/chunking/ChunkerDispatcher.js';
import { ConcurrencyLock } from '../../src/indexer/ConcurrencyLock.js';
import { FingerprintDiffer } from '../../src/indexer/scanner/FingerprintDiffer.js';
import { IvfRebuild } from '../../src/indexer/optimization/IvfRebuild.js';
import type { FileRecord } from '../../src/indexer/scanner/FileScanner.js';
import { reconcileIndex } from '../../src/indexer/IndexReconciler.js';
import { openDb } from '../../src/storage/sqlite.js';
import { ChunksQueueRepo } from '../../src/storage/repositories/ChunksQueueRepo.js';
import { FingerprintsRepo } from '../../src/storage/repositories/FingerprintsRepo.js';
import { IndexStatsRepo } from '../../src/storage/repositories/IndexStatsRepo.js';
import { projectDataRoot, sqliteDbPath } from '@agent-forge/local-memory-shared';
import { RunCoordinator } from '../../src/indexer/RunCoordinator.js';
import { makeDoctorIndexTool } from '../../src/tools/doctorIndex.js';

describe('lease fences around awaited discovery and repair work', () => {
  const previousDataRoot = process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
  let dataRoot: string;
  let projectDir: string;
  let db: Database.Database;
  const extraProjects: string[] = [];

  beforeEach(() => {
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-lease-fence-data-'));
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-lease-fence-project-'));
    process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = dataRoot;
    db = openDb(projectDir);
    mocks.computeFingerprint.mockReset();
    mocks.parseDocument.mockReset();
    mocks.openExistingChunksTable.mockReset().mockResolvedValue(null);
    mocks.scanProject.mockReset().mockResolvedValue([]);
  });

  afterEach(() => {
    try { db.close(); } catch { /* a test may close the database explicitly */ }
    fs.rmSync(dataRoot, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
    for (const extraProject of extraProjects.splice(0)) fs.rmSync(extraProject, { recursive: true, force: true });
    if (previousDataRoot === undefined) delete process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
    else process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = previousDataRoot;
    vi.restoreAllMocks();
  });

  function fence(lost: () => boolean): () => void {
    return () => {
      if (lost()) throw new LeaseLostError('test lease lost');
    };
  }

  it('does not update fingerprints or stale chunks when ownership is lost during hashing', async () => {
    const filePath = path.join(projectDir, 'changed.ts');
    fs.writeFileSync(filePath, 'new contents');
    const fps = new FingerprintsRepo(db);
    fps.upsert({
      project_path: projectDir,
      file_path: filePath,
      size_bytes: 1,
      mtime_ns: 1,
      content_hash_sha256: 'old-hash',
      status: 'parsed',
      retry_count: 0,
      last_indexed_at: 1,
      schema_version: SCHEMA_VERSION,
    });
    new ChunksQueueRepo(db).insertBatch([{
      chunk_id: 'old-chunk',
      project_path: projectDir,
      file_path: filePath,
      raw_text: 'old',
      embedding_status: 'embedded',
      priority: 1,
      created_at: 1,
      updated_at: 1,
      schema_version: SCHEMA_VERSION,
    }]);

    let resolveHash!: (value: { sha256: string }) => void;
    mocks.computeFingerprint.mockImplementationOnce(() => new Promise((resolve) => { resolveHash = resolve; }));
    let lost = false;
    const record: FileRecord = { file_path: filePath, size_bytes: 12, mtime_ns: 2n };
    const diff = new FingerprintDiffer(db, projectDir).diff([record], false, {}, fence(() => lost));
    await vi.waitFor(() => expect(mocks.computeFingerprint).toHaveBeenCalledOnce());
    lost = true;
    resolveHash({ sha256: 'new-hash' });

    await expect(diff).rejects.toBeInstanceOf(LeaseLostError);
    expect(fps.getByPath(projectDir, filePath)).toMatchObject({ status: 'parsed', content_hash_sha256: 'old-hash' });
    expect((db.prepare('SELECT embedding_status FROM chunks_queue WHERE chunk_id = ?').get('old-chunk') as { embedding_status: string }).embedding_status)
      .toBe('embedded');
  });

  it('does not add chunks, retry a parse, or checkpoint after document parsing loses ownership', async () => {
    const filePath = path.join(projectDir, 'waiting.pdf');
    fs.writeFileSync(filePath, 'pdf placeholder');
    const fps = new FingerprintsRepo(db);
    fps.upsert({
      project_path: projectDir,
      file_path: filePath,
      size_bytes: 14,
      mtime_ns: 2,
      content_hash_sha256: 'hash',
      status: 'pending_parse',
      retry_count: 0,
      last_indexed_at: 1,
      schema_version: SCHEMA_VERSION,
    });

    let resolveParse!: (value: string) => void;
    mocks.parseDocument.mockImplementationOnce(() => new Promise((resolve) => { resolveParse = resolve; }));
    let lost = false;
    const dispatch = new ChunkerDispatcher(db, projectDir).dispatch('run-1', 1, fence(() => lost));
    await vi.waitFor(() => expect(mocks.parseDocument).toHaveBeenCalledOnce());
    lost = true;
    resolveParse('extracted document text');

    await expect(dispatch).rejects.toBeInstanceOf(LeaseLostError);
    expect(fps.getByPath(projectDir, filePath)).toMatchObject({ status: 'pending_parse', retry_count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM chunks_queue').get()).toMatchObject({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM index_runs').get()).toMatchObject({ n: 0 });
  });

  it('leaves stale SQLite rows intact when vector deletion finishes after lease loss', async () => {
    const chunkId = 'stale-chunk';
    new ChunksQueueRepo(db).insertBatch([{
      chunk_id: chunkId,
      project_path: projectDir,
      file_path: path.join(projectDir, 'old.ts'),
      raw_text: 'old',
      embedding_status: 'stale',
      priority: 1,
      created_at: 1,
      updated_at: 1,
      schema_version: SCHEMA_VERSION,
    }]);

    let resolveDelete!: () => void;
    const table = { delete: vi.fn(() => new Promise<void>((resolve) => { resolveDelete = resolve; })) };
    mocks.openExistingChunksTable.mockResolvedValueOnce(table);
    let lost = false;
    const reconcile = reconcileIndex(projectDir, db, fence(() => lost));
    await vi.waitFor(() => expect(table.delete).toHaveBeenCalledOnce());
    lost = true;
    resolveDelete();

    await expect(reconcile).rejects.toBeInstanceOf(LeaseLostError);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chunks_queue WHERE chunk_id = ?').get(chunkId)).toMatchObject({ n: 1 });
  });

  it('does not remove SQLite rows after an awaited doctor repair loses ownership', async () => {
    const filePath = path.join(projectDir, 'removed.ts');
    new ChunksQueueRepo(db).insertBatch([{
      chunk_id: 'doctor-stale',
      project_path: projectDir,
      file_path: filePath,
      raw_text: 'old',
      embedding_status: 'embedded',
      priority: 1,
      created_at: 1,
      updated_at: 1,
      schema_version: SCHEMA_VERSION,
    }]);

    let resolveDelete!: () => void;
    const table = { delete: vi.fn(() => new Promise<void>((resolve) => { resolveDelete = resolve; })) };
    let lost = false;
    const doctor = new IndexerDoctor(db);
    const apply = (doctor as unknown as {
      applyAutoFixes: (issues: never[], projectPath: string, table: unknown, assertLease: () => void) => Promise<unknown>;
    }).applyAutoFixes;
    const repairs = apply.call(doctor, [{
      name: 'stale_chunks',
      status: 'warning',
      message: 'stale',
      details: { stale_files: [filePath] },
    }] as never, projectDir, table, fence(() => lost));
    await vi.waitFor(() => expect(table.delete).toHaveBeenCalledOnce());
    lost = true;
    resolveDelete();

    await expect(repairs).rejects.toBeInstanceOf(LeaseLostError);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chunks_queue WHERE chunk_id = ?').get('doctor-stale')).toMatchObject({ n: 1 });
  });

  it('does not persist IVF rebuild status after index creation loses ownership', async () => {
    new IndexStatsRepo(db).upsert({ project_path: projectDir, vector_count: 6000, last_ivf_rebuild_at: 0 });
    let resolveIndex!: () => void;
    const table = { createIndex: vi.fn(() => new Promise<void>((resolve) => { resolveIndex = resolve; })) };
    let lost = false;
    const rebuild = new IvfRebuild(db, projectDir).maybeRebuild(table as never, 96, fence(() => lost));
    await vi.waitFor(() => expect(table.createIndex).toHaveBeenCalledOnce());
    lost = true;
    resolveIndex();

    await expect(rebuild).rejects.toBeInstanceOf(LeaseLostError);
    expect(new IndexStatsRepo(db).get(projectDir)?.last_ivf_rebuild_at).toBe(0);
    expect(db.prepare("SELECT status FROM index_runs WHERE phase = 'ivf_rebuild'").get()).toMatchObject({ status: 'running' });
  });

  it('does not recreate the project database to persist an error after a pipeline loses its lease', async () => {
    const coordinator = new RunCoordinator();
    let releaseScan!: (files: FileRecord[]) => void;
    mocks.scanProject.mockImplementationOnce(() => new Promise((resolve) => { releaseScan = resolve; }));
    let pipeline: Promise<void> | undefined;
    const privateCoordinator = coordinator as unknown as {
      _runPipeline: (runId: string, projectPath: string, phases: string[], options: never) => Promise<void>;
      lostLeases: Set<string>;
    };
    const runPipeline = privateCoordinator._runPipeline.bind(coordinator);
    vi.spyOn(coordinator as never, '_runPipeline' as never).mockImplementation(((runId: string, storagePath: string, phases: string[], options: never) => {
      pipeline = runPipeline(runId, storagePath, phases, options);
      return pipeline;
    }) as never);

    const started = await coordinator.start({ project_path: projectDir, phases: ['discovery'] });
    await vi.waitFor(() => expect(mocks.scanProject).toHaveBeenCalledOnce());
    const replacement = new ConcurrencyLock();
    expect(replacement.reserve(projectDir, 'replacement-owner', Date.now() + LOCK_TTL_MS + 1).acquired).toBe(true);
    fs.rmSync(projectDataRoot(projectDir), { recursive: true, force: true });
    releaseScan([]);

    await expect(pipeline!).rejects.toBeInstanceOf(LeaseLostError);
    await vi.waitFor(() => expect(privateCoordinator.lostLeases.has(started.run_id)).toBe(false));
    expect(fs.existsSync(sqliteDbPath(projectDir))).toBe(false);
    replacement.release(projectDir, 'replacement-owner');
  });

  it('persists ordinary pipeline errors before releasing its lease', async () => {
    mocks.scanProject.mockRejectedValueOnce(new Error('scan failed'));
    const coordinator = new RunCoordinator();
    const started = await coordinator.start({ project_path: projectDir, phases: ['discovery'] });

    await vi.waitFor(() => {
      const row = db.prepare('SELECT status, error FROM index_runs WHERE run_id = ?').get(started.run_id) as
        { status: string; error: string | null } | undefined;
      expect(row).toMatchObject({ status: 'error', error: 'scan failed' });
    });
  });

  it('stops doctor auto-fix when the lease heartbeat reports a replacement owner', async () => {
    const chunkId = 'doctor-error';
    new ChunksQueueRepo(db).insertBatch([{
      chunk_id: chunkId,
      project_path: projectDir,
      file_path: path.join(projectDir, 'file.ts'),
      raw_text: 'code',
      embedding_status: 'error',
      priority: 1,
      created_at: 1,
      updated_at: 1,
      schema_version: SCHEMA_VERSION,
    }]);
    db.close();

    let beginRepair!: () => void;
    let releaseRepair!: () => void;
    const repairEntered = new Promise<void>((resolve) => { beginRepair = resolve; });
    const repairGate = new Promise<void>((resolve) => { releaseRepair = resolve; });
    vi.spyOn(IndexerDoctor.prototype, 'run').mockImplementation(async (_path, _autoFix, assertLease) => {
      beginRepair();
      await repairGate;
      assertLease?.();
      const repairDb = openDb(projectDir);
      repairDb.prepare("UPDATE chunks_queue SET embedding_status = 'pending' WHERE chunk_id = ?").run(chunkId);
      repairDb.close();
      return { healthy: true, checks: [], issues: [], auto_fixed: [], suggested_actions: [] };
    });

    const responsePromise = makeDoctorIndexTool().handler({ project_path: projectDir, auto_fix: true });
    await repairEntered;
    const replacement = new ConcurrencyLock();
    expect(replacement.reserve(projectDir, 'doctor-replacement', Date.now() + LOCK_TTL_MS + 1).acquired).toBe(true);
    releaseRepair();
    const response = await responsePromise;

    expect(response.data).toMatchObject({ error_code: 'LEASE_LOST' });
    const checkDb = openDb(projectDir);
    expect((checkDb.prepare('SELECT embedding_status FROM chunks_queue WHERE chunk_id = ?').get(chunkId) as { embedding_status: string }).embedding_status)
      .toBe('error');
    checkDb.close();
    replacement.release(projectDir, 'doctor-replacement');
  });

  it('doctor repairs the verified trailing-slash legacy storage identity', async () => {
    const legacyProject = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-legacy-doctor-project-'));
    extraProjects.push(legacyProject);
    const storedIdentity = `${legacyProject}${path.sep}`;
    const legacyName = legacyProject
      .replace(/^\/+/, '')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, 128);
    const legacyRoot = path.join(dataRoot, legacyName);
    fs.mkdirSync(legacyRoot, { recursive: true });
    const ownerDb = new Database(path.join(legacyRoot, 'state.db'));
    ownerDb.exec('CREATE TABLE legacy_owner (project_path TEXT NOT NULL)');
    ownerDb.prepare('INSERT INTO legacy_owner(project_path) VALUES (?)').run(storedIdentity);
    ownerDb.close();

    const legacyDb = openDb(storedIdentity);
    new ChunksQueueRepo(legacyDb).insertBatch([{
      chunk_id: 'legacy-doctor-error',
      project_path: storedIdentity,
      file_path: path.join(legacyProject, 'file.ts'),
      raw_text: 'code',
      embedding_status: 'error',
      priority: 1,
      created_at: 1,
      updated_at: 1,
      schema_version: SCHEMA_VERSION,
    }]);
    legacyDb.close();

    const response = await makeDoctorIndexTool().handler({ project_path: legacyProject, auto_fix: true });
    const checkDb = openDb(legacyProject);
    const repaired = checkDb.prepare(
      'SELECT project_path, embedding_status FROM chunks_queue WHERE chunk_id = ?',
    ).get('legacy-doctor-error') as { project_path: string; embedding_status: string };
    checkDb.close();

    expect(repaired).toEqual({ project_path: storedIdentity, embedding_status: 'pending' });
    expect((response.data as { auto_fixed?: { name: string }[] }).auto_fixed?.some((check) => check.name === 'pending_queue')).toBe(true);
  });
});
