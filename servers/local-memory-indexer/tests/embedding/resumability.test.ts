import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../../src/storage/sqlite.js';
import { ChunksQueueRepo } from '../../src/storage/repositories/ChunksQueueRepo.js';
import { IndexRunsRepo } from '../../src/storage/repositories/IndexRunsRepo.js';
import { FingerprintsRepo } from '../../src/storage/repositories/FingerprintsRepo.js';
import { EmbedConsumer } from '../../src/indexer/embedding/EmbedConsumer.js';
import type { EmbeddingBackend, HealthCheckResult, BackendCapabilities } from '../../src/indexer/embedding/EmbeddingBackend.js';
import { SCHEMA_VERSION } from '../../src/constants.js';
import type Database from 'better-sqlite3';

/** Lightweight deterministic mock backend — returns 64-dim unit vectors. */
class MockBackend implements EmbeddingBackend {
  readonly name = 'openrouter' as const;
  readonly batchSize: number;
  embedCount = 0;
  inputs: string[][] = [];
  invalidVectors?: number[][];
  /** If set, throws on the Nth embed() call. */
  throwOnCall?: number;

  constructor(batchSize = 2) { this.batchSize = batchSize; }

  async embed(texts: string[]): Promise<number[][]> {
    this.embedCount++;
    this.inputs.push(texts);
    if (this.throwOnCall !== undefined && this.embedCount === this.throwOnCall) {
      throw new Error('simulated embed failure');
    }
    if (this.invalidVectors) return this.invalidVectors;
    return texts.map((t, i) => Array.from({ length: 64 }, (_, j) => (i + j + this.embedCount) * 0.001));
  }

  async healthCheck(): Promise<HealthCheckResult> {
    return { healthy: true, latencyMs: 1 };
  }

  async getCapabilities(): Promise<BackendCapabilities> {
    return {
      name: 'openrouter',
      model: 'mock',
      available: true,
      gpuAccelerated: false,
      maxBatchSize: this.batchSize,
      dimensions: 64,
      estimatedThroughput: 'test',
    };
  }
}

function seedChunks(repo: ChunksQueueRepo, projectPath: string, count: number): string[] {
  const now = Date.now();
  const ids: string[] = [];
  const rows = Array.from({ length: count }, (_, i) => {
    const id = `chunk-${i + 1}`;
    ids.push(id);
    return {
      chunk_id:         id,
      project_path:     projectPath,
      file_path:        `${projectPath}/src.ts`,
      start_line:       i * 5 + 1,
      end_line:         i * 5 + 5,
      raw_text:         `export function fn${i}() { return ${i}; }`,
      content_hash:     `hash-${i}`,
      embedding_status: 'pending' as const,
      priority:         1,
      created_at:       now + i,
      updated_at:       now + i,
      schema_version:   SCHEMA_VERSION,
    };
  });
  repo.insertBatch(rows);
  return ids;
}

describe('EmbedConsumer — resumability', () => {
  let projectDir: string;
  let db: Database.Database;
  let chunksRepo: ChunksQueueRepo;
  let runsRepo: IndexRunsRepo;
  let fpsRepo: FingerprintsRepo;
  let previousDataRoot: string | undefined;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-resume-'));
    previousDataRoot = process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
    process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = path.join(projectDir, 'data');
    db = openDb(projectDir);
    chunksRepo = new ChunksQueueRepo(db);
    runsRepo   = new IndexRunsRepo(db);
    fpsRepo    = new FingerprintsRepo(db);
    fpsRepo.upsert({ project_path: projectDir, file_path: `${projectDir}/src.ts`, status: 'parsed', schema_version: SCHEMA_VERSION });
  });

  afterEach(() => {
    try { db.close(); } catch { /* may already be closed */ }
    if (previousDataRoot === undefined) delete process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
    else process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = previousDataRoot;
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it('all chunks embedded on a clean run', async () => {
    seedChunks(chunksRepo, projectDir, 4);
    runsRepo.create({ run_id: 'run-1', project_path: projectDir, status: 'running', started_at: Date.now() });

    const backend = new MockBackend(2);
    const consumer = new EmbedConsumer(db, projectDir, backend);
    const stats = await consumer.run('run-1', { enrich: false });

    expect(stats.chunks_embedded).toBe(4);
    expect(stats.chunks_errored).toBe(0);
    expect(chunksRepo.countPending(projectDir)).toBe(0);
    expect(chunksRepo.countEmbedded(projectDir)).toBe(4);
  });

  it('restart after partial completion embeds only remaining chunks', async () => {
    // Seed 6 chunks. MockBackend with batchSize=2 processes 3 batches.
    // throwOnCall=2 → batch 2 (chunks 3-4) fails → those 2 are marked 'error'.
    // Batches 1 and 3 succeed → 4 embedded total.
    // Restart: reset the 2 errored chunks to pending → 2 more embedded.
    seedChunks(chunksRepo, projectDir, 6);
    runsRepo.create({ run_id: 'run-2', project_path: projectDir, status: 'running', started_at: Date.now() });

    const backend1 = new MockBackend(2);
    backend1.throwOnCall = 2; // fail on 2nd embed() call (batch 2 of 3)
    const consumer1 = new EmbedConsumer(db, projectDir, backend1);
    const stats1 = await consumer1.run('run-2', { enrich: false });

    // Batches 1 and 3 succeeded; batch 2 errored
    expect(stats1.chunks_embedded).toBe(4);
    expect(stats1.chunks_errored).toBe(2);
    expect(chunksRepo.countEmbedded(projectDir)).toBe(4);

    // Restart automatically retries errored chunks and preserves prior successful batches.
    expect(db.prepare(`SELECT COUNT(*) AS n FROM chunks_queue WHERE project_path = ? AND embedding_status = 'error'`).get(projectDir)).toEqual({ n: 2 });
    expect(stats1.final_status).toBe('interrupted');
    expect(stats1.remaining_errors).toBe(2);
    expect(runsRepo.getById('run-2')?.status).toBe('interrupted');

    // Second run: only the 2 previously errored chunks are pending
    runsRepo.create({ run_id: 'run-3', project_path: projectDir, status: 'running', started_at: Date.now() });
    const consumer2 = new EmbedConsumer(db, projectDir, new MockBackend(2));
    const stats2 = await consumer2.run('run-3', { enrich: false });

    expect(stats2.chunks_embedded).toBe(2);
    expect(stats2.chunks_errored).toBe(0);
    expect(chunksRepo.countPending(projectDir)).toBe(0);
    expect(chunksRepo.countEmbedded(projectDir)).toBe(6); // all 6 total
  });

  it('re-run on fully embedded project embeds 0 chunks', async () => {
    seedChunks(chunksRepo, projectDir, 3);
    runsRepo.create({ run_id: 'run-4', project_path: projectDir, status: 'running', started_at: Date.now() });

    const backend = new MockBackend(10);
    const consumer1 = new EmbedConsumer(db, projectDir, backend);
    await consumer1.run('run-4', { enrich: false });

    // Re-run
    runsRepo.create({ run_id: 'run-5', project_path: projectDir, status: 'running', started_at: Date.now() });
    const consumer2 = new EmbedConsumer(db, projectDir, new MockBackend(10));
    const stats = await consumer2.run('run-5', { enrich: false });

    expect(stats.chunks_embedded).toBe(0);
  });

  it('LanceDB upsert by chunk_id prevents duplicates on re-embed', async () => {
    const ids = seedChunks(chunksRepo, projectDir, 2);
    runsRepo.create({ run_id: 'run-6', project_path: projectDir, status: 'running', started_at: Date.now() });

    // First full run
    const b1 = new MockBackend(10);
    const c1 = new EmbedConsumer(db, projectDir, b1);
    await c1.run('run-6', { enrich: false });

    // Force chunks back to pending to simulate re-embed scenario
    db.prepare(`UPDATE chunks_queue SET embedding_status='pending'`).run();

    runsRepo.create({ run_id: 'run-7', project_path: projectDir, status: 'running', started_at: Date.now() });
    const b2 = new MockBackend(10);
    const c2 = new EmbedConsumer(db, projectDir, b2);
    await c2.run('run-7', { enrich: false });

    // LanceDB should still have exactly 2 records (upsert idempotency)
    const { openChunksTable } = await import('../../src/storage/lancedb.js');
    const table = await openChunksTable(projectDir, 64);
    const safePath = projectDir.replace(/'/g, "''");
    const rows = await table.query().where(`project_path = '${safePath}'`).toArray();
    expect(rows.length).toBe(2);
  });

  it('pause mid-run stops after current batch', async () => {
    seedChunks(chunksRepo, projectDir, 10);
    runsRepo.create({ run_id: 'run-8', project_path: projectDir, status: 'running', started_at: Date.now() });

    const backend = new MockBackend(2);
    const consumer = new EmbedConsumer(db, projectDir, backend);

    consumer.requestPause();
    const pauseWait = consumer.waitForPause();
    const runPromise = consumer.run('run-8', { enrich: false });
    await pauseWait;
    const stats = await runPromise;

    expect(stats.paused).toBe(true);
    expect(stats.chunks_embedded).toBeLessThanOrEqual(2);
    expect(runsRepo.getById('run-8')?.status).toBe('paused');
  });

  it('waitForPause resolves when pause is acknowledged', async () => {
    seedChunks(chunksRepo, projectDir, 6);
    runsRepo.create({ run_id: 'run-9', project_path: projectDir, status: 'running', started_at: Date.now() });

    const backend = new MockBackend(2);
    const consumer = new EmbedConsumer(db, projectDir, backend);

    consumer.requestPause();
    const pauseWait = consumer.waitForPause();
    const runPromise = consumer.run('run-9', { enrich: false });
    await pauseWait;
    const stats = await runPromise;

    expect(stats.paused).toBe(true);
    expect(stats.chunks_embedded).toBeLessThanOrEqual(2);
    expect(runsRepo.getById('run-9')?.status).toBe('paused');
  });

  it('rejects malformed vectors before writing records and leaves chunks resumable', async () => {
    seedChunks(chunksRepo, projectDir, 2);
    runsRepo.create({ run_id: 'run-invalid-vector', project_path: projectDir, status: 'running', started_at: Date.now() });
    const backend = new MockBackend(2);
    backend.invalidVectors = [Array(64).fill(Number.NaN), Array(64).fill(1)];

    const stats = await new EmbedConsumer(db, projectDir, backend).run('run-invalid-vector', { enrich: false, vectorDim: 64 });

    expect(stats.final_status).toBe('interrupted');
    expect(stats.remaining_errors).toBe(2);
    expect(chunksRepo.countEmbedded(projectDir)).toBe(0);
    const { openChunksTable } = await import('../../src/storage/lancedb.js');
    const table = await openChunksTable(projectDir, 64);
    expect(await table.countRows()).toBe(0);
  });

  it('uses stored enriched text consistently for embedding and Lance text', async () => {
    const ids = seedChunks(chunksRepo, projectDir, 1);
    const enrichedText = '[SUMMARY]\nstored summary\n[CODE]\nstored code';
    chunksRepo.setEnrichedText(ids[0]!, enrichedText);
    runsRepo.create({ run_id: 'run-enriched-resume', project_path: projectDir, status: 'running', started_at: Date.now() });
    const backend = new MockBackend(2);

    await new EmbedConsumer(db, projectDir, backend).run('run-enriched-resume', { enrich: false, vectorDim: 64 });

    expect(backend.inputs[0]?.[0]).toBe(enrichedText);
    const { openChunksTable } = await import('../../src/storage/lancedb.js');
    const table = await openChunksTable(projectDir, 64);
    const rows = await table.query().toArray();
    expect(rows[0]?.['text']).toBe(enrichedText);
  });

  it('settles pause waiters when backend startup fails', async () => {
    seedChunks(chunksRepo, projectDir, 1);
    runsRepo.create({ run_id: 'run-pause-failure', project_path: projectDir, status: 'running', started_at: Date.now() });
    const backend: EmbeddingBackend = {
      name: 'openrouter',
      batchSize: 2,
      embed: async () => { throw new Error('probe failed'); },
      healthCheck: async () => ({ healthy: true, latencyMs: 0 }),
      getCapabilities: async () => ({ name: 'openrouter', model: 'mock', available: true, gpuAccelerated: false, maxBatchSize: 2, dimensions: 64, estimatedThroughput: 'test' }),
    };
    const consumer = new EmbedConsumer(db, projectDir, backend);
    consumer.requestPause();
    const acknowledged = consumer.waitForPause();

    await expect(consumer.run('run-pause-failure')).rejects.toThrow('probe failed');
    await expect(acknowledged).resolves.toBeUndefined();
  });

  it('stops without queue or Lance writes when lease is lost during embedding', async () => {
    seedChunks(chunksRepo, projectDir, 1);
    runsRepo.create({ run_id: 'run-lease-loss', project_path: projectDir, status: 'running', started_at: Date.now() });
    let leaseValid = true;
    const backend = new MockBackend(2);
    backend.embed = async (texts: string[]) => {
      backend.inputs.push(texts);
      leaseValid = false;
      return [Array(64).fill(1)];
    };
    const consumer = new EmbedConsumer(db, projectDir, backend);

    await expect(consumer.run('run-lease-loss', {
      enrich: false,
      vectorDim: 64,
      assertLease: () => { if (!leaseValid) throw new Error('project lease lost'); },
    })).rejects.toThrow('project lease lost');

    expect(chunksRepo.countPending(projectDir)).toBe(1);
    expect(chunksRepo.countEmbedded(projectDir)).toBe(0);
    const { openChunksTable } = await import('../../src/storage/lancedb.js');
    const table = await openChunksTable(projectDir, 64);
    expect(await table.countRows()).toBe(0);
  });
});
