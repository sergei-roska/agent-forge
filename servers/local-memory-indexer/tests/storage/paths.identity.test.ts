import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { RunCoordinator } from '../../src/indexer/RunCoordinator.js';
import { ChunksQueueRepo } from '../../src/storage/repositories/ChunksQueueRepo.js';
import { IndexRunsRepo } from '../../src/storage/repositories/IndexRunsRepo.js';
import { openDb } from '../../src/storage/sqlite.js';
import { SCHEMA_VERSION } from '../../src/constants.js';

const roots: string[] = [];
const priorRoots = new Map<string, string | undefined>();

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-memory-identity-'));
  roots.push(root);
  return root;
}

function oldSlug(projectPath: string): string {
  return projectPath.replace(/^\/+/, '').replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 128);
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  for (const [key, value] of priorRoots) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  priorRoots.clear();
});

describe('project storage identity across resume', () => {
  it('resumes pending legacy chunks with the stored trailing-slash identity', async () => {
    const dataRoot = tempRoot();
    const canonicalProject = '/work/project';
    const storedProject = `${canonicalProject}/`;
    const envKey = 'LOCAL_VECTOR_SEARCH_DATA_ROOT';
    priorRoots.set(envKey, process.env[envKey]);
    process.env[envKey] = dataRoot;

    const legacyDir = path.join(dataRoot, oldSlug(canonicalProject));
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyDb = new Database(path.join(legacyDir, 'state.db'));
    legacyDb.exec('CREATE TABLE project_state (project_path TEXT NOT NULL)');
    legacyDb.prepare('INSERT INTO project_state(project_path) VALUES (?)').run(storedProject);
    legacyDb.close();

    const db = openDb(canonicalProject);
    const now = Date.now();
    new IndexRunsRepo(db).create({
      run_id: 'legacy-paused-run',
      project_path: storedProject,
      phase: 'embedding',
      status: 'paused',
      started_at: now,
      updated_at: now,
      schema_version: SCHEMA_VERSION,
      options_json: JSON.stringify({ phases: ['discovery', 'embedding'], enrich: false, batch_size: 1 }),
    });
    new ChunksQueueRepo(db).insertBatch([{
      chunk_id: 'legacy-pending-chunk',
      project_path: storedProject,
      file_path: `${storedProject}src.ts`,
      start_line: 1,
      end_line: 3,
      raw_text: 'export const legacyResumeIdentity = true;',
      content_hash: 'legacy-hash',
      embedding_status: 'pending',
      priority: 1,
      created_at: now,
      updated_at: now,
      schema_version: SCHEMA_VERSION,
    }]);
    db.close();

    let embeddedTexts: string[][] = [];
    const backend = {
      name: 'openrouter' as const,
      batchSize: 1,
      model: 'test-model',
      async embed(texts: string[]) {
        embeddedTexts = [...embeddedTexts, texts];
        return texts.map(() => Array.from({ length: 64 }, () => 0.125));
      },
      async healthCheck() { return { healthy: true, latencyMs: 0 }; },
      async getCapabilities() {
        return {
          name: 'openrouter' as const,
          model: 'test-model',
          available: true,
          gpuAccelerated: false,
          maxBatchSize: 1,
          dimensions: 64,
          estimatedThroughput: 'test',
        };
      },
    };
    const coordinator = new RunCoordinator();
    (coordinator as unknown as { _preflightBackend: () => Promise<unknown> })._preflightBackend = async () => ({
      backend,
      name: 'openrouter',
      model: 'test-model',
      vectorDim: 64,
    });

    const resumed = await coordinator.resume('legacy-paused-run', canonicalProject);
    expect(resumed.status).toBe('resumed');
    expect(resumed.chunks_remaining).toBe(1);

    const deadline = Date.now() + 10_000;
    let completedRun: ReturnType<IndexRunsRepo['getById']>;
    let pending = 1;
    let leaseReleased = false;
    do {
      const pollDb = openDb(canonicalProject);
      completedRun = new IndexRunsRepo(pollDb).getById(resumed.run_id);
      pending = new ChunksQueueRepo(pollDb).countPending(storedProject);
      pollDb.close();
      const leasePath = path.join(dataRoot, '.indexer-leases.sqlite');
      if (fs.existsSync(leasePath)) {
        const leaseDb = new Database(leasePath, { readonly: true, fileMustExist: true });
        const row = leaseDb.prepare('SELECT 1 FROM project_leases WHERE project_path = ?').get(canonicalProject);
        leaseDb.close();
        leaseReleased = row === undefined;
      }
      if (completedRun?.status === 'completed' && pending === 0 && leaseReleased) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    } while (Date.now() < deadline);

    expect(embeddedTexts).toEqual([['export const legacyResumeIdentity = true;']]);
    expect(completedRun?.status).toBe('completed');
    expect(pending).toBe(0);
    expect(leaseReleased).toBe(true);
  });
});
