import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { SearchEngine, type QueryEmbedderLike } from '../../src/search/SearchEngine.js';
import { getNeighbors } from '../../src/search/neighbors.js';
import { buildContextPack } from '../../src/search/contextPack.js';
import { ChunkerDispatcher } from '../../../local-memory-indexer/src/indexer/chunking/ChunkerDispatcher.js';
import { EmbedConsumer } from '../../../local-memory-indexer/src/indexer/embedding/EmbedConsumer.js';
import type {
  BackendCapabilities,
  EmbeddingBackend,
  HealthCheckResult,
} from '../../../local-memory-indexer/src/indexer/embedding/EmbeddingBackend.js';
import { FingerprintsRepo } from '../../../local-memory-indexer/src/storage/repositories/FingerprintsRepo.js';
import { IndexRunsRepo } from '../../../local-memory-indexer/src/storage/repositories/IndexRunsRepo.js';
import { openDb } from '../../../local-memory-indexer/src/storage/sqlite.js';
import { SCHEMA_VERSION } from '../../../local-memory-indexer/src/constants.js';

const VECTOR_DIM = 8;

class FakeEmbeddingBackend implements EmbeddingBackend {
  readonly name = 'openrouter' as const;
  readonly model = 'audit/fragment-test';
  readonly batchSize = 8;

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map(() => new Array<number>(VECTOR_DIM).fill(1));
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
  async embed() {
    return { vector: new Array<number>(VECTOR_DIM).fill(1), backend: 'openrouter' };
  },
  async probe() {
    return { available: true, backend: 'openrouter' };
  },
};

let projectDir: string;
let dataRoot: string;
let previousDataRoot: string | undefined;
let previousDefaultProject: string | undefined;
let db: Database.Database | undefined;
let search: SearchEngine | undefined;

beforeEach(() => {
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lms-fragment-project-'));
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lms-fragment-data-'));
  previousDataRoot = process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
  previousDefaultProject = process.env['LOCAL_VECTOR_SEARCH_DEFAULT_PROJECT'];
  process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = dataRoot;
  process.env['LOCAL_VECTOR_SEARCH_DEFAULT_PROJECT'] = projectDir;
  db = undefined;
  search = undefined;
});

afterEach(() => {
  search?.close();
  db?.close();
  if (previousDataRoot === undefined) delete process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
  else process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = previousDataRoot;
  if (previousDefaultProject === undefined) delete process.env['LOCAL_VECTOR_SEARCH_DEFAULT_PROJECT'];
  else process.env['LOCAL_VECTOR_SEARCH_DEFAULT_PROJECT'] = previousDefaultProject;
  fs.rmSync(projectDir, { recursive: true, force: true });
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

describe('same-line fragments across indexer and search', () => {
  it('keeps all fragments distinct and ordered in SQLite, LanceDB neighbors, and context packs', async () => {
    const source = `${'a'.repeat(4000)}${'b'.repeat(4000)}${'c'.repeat(1000)}`;
    const filePath = path.join(projectDir, 'long.txt');
    fs.writeFileSync(filePath, source);
    db = openDb(projectDir);
    new FingerprintsRepo(db).upsert({
      project_path: projectDir,
      file_path: filePath,
      content_hash_sha256: 'test-content-hash',
      status: 'pending_parse',
      schema_version: SCHEMA_VERSION,
    });
    const runs = new IndexRunsRepo(db);
    runs.create({ run_id: 'fragment-integration', project_path: projectDir, status: 'running', started_at: Date.now() });

    await new ChunkerDispatcher(db, projectDir).dispatch('fragment-integration', 1);
    const embedding = await new EmbedConsumer(db, projectDir, new FakeEmbeddingBackend()).run('fragment-integration', {
      enrich: false, embedModel: 'audit/fragment-test', vectorDim: VECTOR_DIM,
    });
    expect(embedding.chunks_embedded).toBe(3);

    const rows = db.prepare(
      'SELECT chunk_id, raw_text FROM chunks_queue WHERE project_path = ? AND file_path = ? ORDER BY chunk_id',
    ).all(projectDir, filePath) as { chunk_id: string; raw_text: string }[];
    const ids = rows.map((row) => row.chunk_id);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(rows.map((row) => row.raw_text).join('')).toBe(source);
    expect([...ids].sort()).toEqual(ids);

    search = new SearchEngine(fakeQueryEmbedder);
    const neighbors = await getNeighbors(search, projectDir, ids[1]!, 1, 1);
    expect(neighbors.before.map((chunk) => chunk.chunk_id)).toEqual([ids[0]]);
    expect(neighbors.after.map((chunk) => chunk.chunk_id)).toEqual([ids[2]]);
    expect(neighbors.before[0]?.raw_text).toBe('a'.repeat(4000));
    expect(neighbors.target?.raw_text).toBe('b'.repeat(4000));
    expect(neighbors.after[0]?.raw_text).toBe('c'.repeat(1000));

    const retrieveParams = {
      query: 'fragment context', projectPath: projectDir,
      alpha: 0.65, rrfK: 60, recencyWeight: 0, gapThreshold: 0,
      legs: 'hybrid' as const,
    };
    const retrieved = await search.retrieve(retrieveParams);
    const hitsById = new Map(retrieved.results.map((hit) => [hit.row.chunk_id, hit]));
    expect(ids.every((id) => hitsById.has(id))).toBe(true);
    const reversedResults = [...ids].reverse().map((id) => hitsById.get(id)!);
    expect(reversedResults.map((hit) => hit.row.chunk_id)).toEqual([...ids].reverse());
    const reversedRankEngine = {
      retrieve: async () => ({ ...retrieved, results: reversedResults }),
    } as unknown as SearchEngine;

    const pack = await buildContextPack(reversedRankEngine, {
      query: 'fragment context', projectPath: projectDir, maxFiles: 1, maxChars: 20000,
      includeNeighbors: false, neighborHops: 0, rerank: false,
      truncateStrategy: 'head', alpha: 0.65,
    });
    expect(pack.excerpts.map((excerpt) => excerpt.chunk_id)).toEqual(ids);
    expect(pack.excerpts.map((excerpt) => excerpt.text).join('')).toBe(source);
  });
});
