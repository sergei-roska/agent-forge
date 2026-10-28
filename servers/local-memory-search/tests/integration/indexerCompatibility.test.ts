import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { SearchEngine, type QueryEmbedderLike } from '../../src/search/SearchEngine.js';
import { resolveProjectPath } from '../../src/config.js';
import { projectDataRoot as searchProjectDataRoot, slugify as searchSlugify } from '../../src/storage/paths.js';
import { SqliteReader } from '../../src/storage/SqliteReader.js';
import { FingerprintDiffer } from '../../../local-memory-indexer/src/indexer/scanner/FingerprintDiffer.js';
import { scanProject } from '../../../local-memory-indexer/src/indexer/scanner/FileScanner.js';
import { ChunkerDispatcher } from '../../../local-memory-indexer/src/indexer/chunking/ChunkerDispatcher.js';
import { EmbedConsumer } from '../../../local-memory-indexer/src/indexer/embedding/EmbedConsumer.js';
import type {
  BackendCapabilities,
  EmbeddingBackend,
  HealthCheckResult,
} from '../../../local-memory-indexer/src/indexer/embedding/EmbeddingBackend.js';
import { reconcileIndex } from '../../../local-memory-indexer/src/indexer/IndexReconciler.js';
import { projectDataRoot, slugify } from '../../../local-memory-indexer/src/storage/paths.js';
import { readExistingChunksTable } from '../../../local-memory-indexer/src/storage/lancedb.js';
import { openDb } from '../../../local-memory-indexer/src/storage/sqlite.js';
import { IndexRunsRepo } from '../../../local-memory-indexer/src/storage/repositories/IndexRunsRepo.js';
import { SCHEMA_VERSION } from '../../../local-memory-indexer/src/constants.js';

const DATA_ROOT_ENV = 'LOCAL_VECTOR_SEARCH_DATA_ROOT';
const VECTOR_DIM = 8;

class FakeEmbeddingBackend implements EmbeddingBackend {
  readonly name = 'openrouter' as const;
  readonly model = 'audit/mock';
  readonly batchSize = 8;

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => {
      const vector = new Array<number>(VECTOR_DIM).fill(0);
      for (let i = 0; i < text.length; i++) vector[i % VECTOR_DIM] += 1;
      return vector;
    });
  }

  async healthCheck(): Promise<HealthCheckResult> {
    return { healthy: true, latencyMs: 0 };
  }

  async getCapabilities(): Promise<BackendCapabilities> {
    return {
      name: 'openrouter', model: this.model, available: true, gpuAccelerated: false,
      maxBatchSize: this.batchSize, dimensions: VECTOR_DIM, estimatedThroughput: 'test',
    };
  }
}

const fakeQueryEmbedder: QueryEmbedderLike = {
  async embed(query) {
    const vector = new Array<number>(VECTOR_DIM).fill(0);
    for (let i = 0; i < query.length; i++) vector[i % VECTOR_DIM] += 1;
    return { vector, backend: 'openrouter' };
  },
  async probe() {
    return { available: true, backend: 'openrouter' };
  },
};

let projectDir: string;
let dataRoot: string;
let previousDataRoot: string | undefined;
let db: Database.Database | undefined;
let search: SearchEngine;

beforeEach(() => {
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-compat-project-'));
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'server-compat-data-'));
  previousDataRoot = process.env[DATA_ROOT_ENV];
  process.env[DATA_ROOT_ENV] = dataRoot;
  db = undefined;
  search = new SearchEngine(fakeQueryEmbedder);
});

afterEach(() => {
  search.close();
  try { db?.close(); } catch { /* already closed during database replacement */ }
  if (previousDataRoot === undefined) delete process.env[DATA_ROOT_ENV];
  else process.env[DATA_ROOT_ENV] = previousDataRoot;
  fs.rmSync(projectDir, { recursive: true, force: true });
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

async function indexProject(runId: string): Promise<void> {
  if (!db) throw new Error('Indexer database is not open.');
  const files = await scanProject(projectDir, { workerCount: 1 });
  const differ = new FingerprintDiffer(db, projectDir, 1);
  await differ.diff(files, true);
  const runs = new IndexRunsRepo(db);
  runs.create({ run_id: runId, project_path: projectDir, status: 'running', started_at: Date.now() });
  await new ChunkerDispatcher(db, projectDir).dispatch(runId, 1);
  await new EmbedConsumer(db, projectDir, new FakeEmbeddingBackend()).run(runId, {
    enrich: false,
    embedModel: 'audit/mock',
    vectorDim: VECTOR_DIM,
  });
}

function retrieve(query: string, cacheBust = false) {
  return search.retrieve({
    query,
    projectPath: projectDir,
    alpha: 0.65,
    rrfK: 60,
    recencyWeight: 0,
    gapThreshold: 0.25,
    legs: 'hybrid',
    cacheBust,
  });
}

describe('local-memory-indexer and local-memory-search compatibility', () => {
  it('shares project paths, SQLite provenance, vector dimensions, and reconciled content', async () => {
    const file = path.join(projectDir, 'source.ts');
    fs.writeFileSync(file, "export function priorSignal() { return 'oldsignal'; }\n");
    db = openDb(projectDir);

    expect(projectDataRoot(projectDir)).toBe(path.join(dataRoot, slugify(projectDir)));
    expect(searchProjectDataRoot(projectDir)).toBe(projectDataRoot(projectDir));
    expect(searchSlugify(projectDir)).toBe(slugify(projectDir));

    await indexProject('initial-index');
    const provenance = SqliteReader.open(projectDir);
    expect(provenance?.indexProvenance(projectDir)).toEqual({
      embed_backend: 'openrouter', embed_model: 'audit/mock', vector_dim: VECTOR_DIM,
    });
    provenance?.close();
    expect((await readExistingChunksTable(projectDir)).vectorDim).toBe(VECTOR_DIM);
    expect(await (await search.lance(projectDir))?.vectorDim()).toBe(VECTOR_DIM);

    const first = await retrieve('oldsignal');
    expect(first.results.some((result) => result.row.raw_text?.includes('oldsignal'))).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 10));
    fs.writeFileSync(file, "export function currentSignal() { return 'newsignal'; }\n");
    const files = await scanProject(projectDir, { workerCount: 1 });
    await new FingerprintDiffer(db!, projectDir, 1).diff(files, true);
    const runs = new IndexRunsRepo(db!);
    runs.create({ run_id: 'replacement-index', project_path: projectDir, status: 'running', started_at: Date.now() });
    await new ChunkerDispatcher(db!, projectDir).dispatch('replacement-index', 1);
    await new EmbedConsumer(db!, projectDir, new FakeEmbeddingBackend()).run('replacement-index', {
      enrich: false, embedModel: 'audit/mock', vectorDim: VECTOR_DIM,
    });
    await reconcileIndex(projectDir, db!);

    expect((await readExistingChunksTable(projectDir)).rowCount).toBe(1);
    const remaining = await retrieve('newsignal', true);
    expect(remaining.results.some((result) => result.row.raw_text?.includes('newsignal'))).toBe(true);
    expect((await retrieve('oldsignal', true)).results.some((result) => result.row.raw_text?.includes('oldsignal'))).toBe(false);
    expect(db!.prepare('SELECT COUNT(*) AS n FROM graph_nodes WHERE project_path = ? AND symbol_name = ?')
      .get(projectDir, 'priorSignal')).toMatchObject({ n: 0 });
  });

  it('invalidates cached readers and picks up provenance after the index database is replaced', async () => {
    fs.writeFileSync(path.join(projectDir, 'source.ts'), "export function firstGeneration() { return 'firstgeneration'; }\n");
    db = openDb(projectDir);
    await indexProject('first-generation');
    expect((await retrieve('firstgeneration')).results.length).toBeGreaterThan(0);

    const storageDir = projectDataRoot(projectDir);
    db.close();
    db = undefined;
    fs.rmSync(storageDir, { recursive: true, force: true });

    fs.writeFileSync(path.join(projectDir, 'source.ts'), "export function secondGeneration() { return 'secondgeneration'; }\n");
    db = openDb(projectDir);
    await indexProject('second-generation');

    const second = await retrieve('secondgeneration', true);
    expect(second.results.some((result) => result.row.raw_text?.includes('secondgeneration'))).toBe(true);
    expect((await retrieve('firstgeneration', true)).results.some((result) => result.row.raw_text?.includes('firstgeneration'))).toBe(false);
    const provenance = SqliteReader.open(projectDir);
    expect(provenance?.indexProvenance(projectDir)).toEqual({
      embed_backend: 'openrouter', embed_model: 'audit/mock', vector_dim: VECTOR_DIM,
    });
    provenance?.close();
  });

  it('isolates project directories whose legacy slugs collide', async () => {
    const firstProject = '/tmp/compatibility/a-b';
    const secondProject = '/tmp/compatibility/a_b';
    expect(slugify(firstProject)).not.toBe(slugify(secondProject));
    expect(projectDataRoot(firstProject)).not.toBe(projectDataRoot(secondProject));
    expect(searchProjectDataRoot(firstProject)).not.toBe(searchProjectDataRoot(secondProject));
  });

  it('uses the stored trailing-slash identity for search and pending indexing', async () => {
    const legacyProject = path.join(projectDir, 'legacy-project');
    fs.mkdirSync(legacyProject);
    const legacyDataDir = path.join(dataRoot, legacyProject.replace(/^\/+/, '').replaceAll(path.sep, '_'));

    // Create the legacy database through the indexer, then move the complete
    // project store to its historical slug directory and seed its raw identity.
    db = openDb(legacyProject);
    const canonicalStore = projectDataRoot(legacyProject);
    const trailingIdentity = `${legacyProject}${path.sep}`;
    db.prepare('INSERT INTO index_meta (project_path, embed_backend, embed_model, vector_dim, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(trailingIdentity, 'openrouter', 'audit/mock', VECTOR_DIM, Date.now(), Date.now());
    db.prepare('INSERT INTO file_fingerprints (project_path, file_path, status, schema_version) VALUES (?, ?, ?, ?)')
      .run(trailingIdentity, path.join(trailingIdentity, 'source.ts'), 'parsed', SCHEMA_VERSION);
    db.close();
    db = undefined;
    fs.rmSync(legacyDataDir, { recursive: true, force: true });
    fs.renameSync(canonicalStore, legacyDataDir);

    expect(resolveProjectPath(legacyProject)).toBe(trailingIdentity);
    db = openDb(trailingIdentity);
    const now = Date.now();
    const queueRow = {
      chunk_id: 'pending-legacy', project_path: trailingIdentity,
      file_path: path.join(trailingIdentity, 'source.ts'), start_line: 1, end_line: 1,
      raw_text: 'legacy pending searchable content', content_hash: 'legacy-hash',
      embedding_status: 'pending', priority: 1, created_at: now, updated_at: now,
      schema_version: SCHEMA_VERSION,
    };
    db.prepare(`INSERT INTO chunks_queue
      (chunk_id, project_path, file_path, start_line, end_line, raw_text, content_hash,
       embedding_status, priority, created_at, updated_at, schema_version)
      VALUES (@chunk_id, @project_path, @file_path, @start_line, @end_line, @raw_text, @content_hash,
       @embedding_status, @priority, @created_at, @updated_at, @schema_version)`).run(queueRow);
    new IndexRunsRepo(db).create({ run_id: 'legacy-index', project_path: trailingIdentity, status: 'running', started_at: now });
    await new EmbedConsumer(db, trailingIdentity, new FakeEmbeddingBackend()).run('legacy-index', {
      enrich: false, embedModel: 'audit/mock', vectorDim: VECTOR_DIM,
    });

    const outcome = await search.retrieve({
      query: 'legacy pending searchable content', projectPath: resolveProjectPath(legacyProject),
      alpha: 0.65, rrfK: 60, recencyWeight: 0, gapThreshold: 0.25, legs: 'hybrid', cacheBust: true,
    });
    expect(outcome.results.some((result) => result.row.project_path === trailingIdentity)).toBe(true);
    const reader = SqliteReader.open(trailingIdentity);
    expect(reader?.indexProvenance(trailingIdentity)).toEqual({
      embed_backend: 'openrouter', embed_model: 'audit/mock', vector_dim: VECTOR_DIM,
    });
    reader?.close();
  });
});
