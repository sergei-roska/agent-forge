import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SearchEngine, type QueryEmbedderLike } from '../../src/search/SearchEngine.js';
import type { RetrieveParams } from '../../src/search/SearchEngine.js';
import { seedLanceDb, seedSqlite, VECTOR_DIM, type SeedChunk } from '../fixtures.js';

/**
 * Retrieval evaluation harness (improvement #2).
 *
 * This is a DETERMINISTIC, hermetic regression guard for the ranking pipeline:
 * RRF fusion, identifier boost, recency, gap filtering, and per-leg behaviour.
 * It runs in CI with no network and no OpenRouter key, using a keyword-mapping
 * embedder that simulates semantic similarity (query topic -> basis vector) so
 * the semantic leg is exercised without live embeddings.
 *
 * It measures RANKING quality, not true semantic quality. To evaluate real
 * semantic recall, see "Live mode" at the bottom of this file: index a real
 * repository with the indexer, point LOCAL_VECTOR_SEARCH_DATA_ROOT at it, set
 * OPENROUTER_API_KEY + EVAL_LIVE=1, and swap the fake embedder for the real
 * QueryEmbedder. The golden set format (query -> relevant chunk_ids) is
 * identical, so the metrics below reuse unchanged.
 */

const PROJECT = '/virtual/eval-project';

// ── Fixture corpus: 6 topical chunks, each on a distinct basis vector ─────────
interface Topic {
  id: string;
  basis: number;
  file: string;
  fn: string;
  text: string;
  keywords: string[];
}

const TOPICS: Topic[] = [
  { id: 'c_auth', basis: 0, file: 'src/auth/login.ts', fn: 'authenticateUser', text: 'authenticate user login session token validation', keywords: ['auth', 'login', 'session', 'token', 'authenticate'] },
  { id: 'c_db', basis: 1, file: 'src/db/pool.ts', fn: 'createConnectionPool', text: 'database connection pool acquire release lease', keywords: ['database', 'connection', 'pool', 'acquire', 'db'] },
  { id: 'c_cache', basis: 2, file: 'src/cache/redis.ts', fn: 'invalidateCache', text: 'redis cache invalidation ttl eviction key', keywords: ['cache', 'redis', 'ttl', 'eviction', 'invalidat'] },
  { id: 'c_route', basis: 3, file: 'src/http/router.ts', fn: 'registerRoute', text: 'http router register route middleware handler', keywords: ['http', 'router', 'route', 'middleware', 'endpoint'] },
  { id: 'c_queue', basis: 4, file: 'src/queue/worker.ts', fn: 'processJob', text: 'queue worker process job retry backoff dispatch', keywords: ['queue', 'worker', 'job', 'retry', 'backoff'] },
  { id: 'c_metrics', basis: 5, file: 'src/obs/metrics.ts', fn: 'recordMetric', text: 'metrics prometheus counter histogram observe gauge', keywords: ['metric', 'prometheus', 'counter', 'histogram', 'observe'] },
];

function unit(i: number): number[] {
  const v = new Array<number>(VECTOR_DIM).fill(0);
  v[i % VECTOR_DIM] = 1;
  return v;
}

const CHUNKS: SeedChunk[] = TOPICS.map((t) => ({
  chunk_id: t.id,
  file_path: `${PROJECT}/${t.file}`,
  start_line: 1,
  end_line: 20,
  text: t.text,
  vector: unit(t.basis),
  function_name: t.fn,
  language: 'typescript',
}));

// ── Deterministic embedder: maps a query to the basis vector of its topic ────
// Simulates "semantically similar query -> chunk" without a live model. The
// first topic (in declaration order) with a keyword hit wins, which keeps the
// mapping stable and reproducible.
const fakeEmbedder: QueryEmbedderLike = {
  async embed(query: string) {
    const q = query.toLowerCase();
    const match = TOPICS.find((t) => t.keywords.some((k) => q.includes(k)));
    return { vector: unit(match ? match.basis : 0), backend: 'ollama' };
  },
  async probe() {
    return { available: true, backend: 'ollama', model: 'qwen3-embedding:4b', vector_dim: VECTOR_DIM };
  },
};

// ── Golden set: query -> relevant chunk_ids ───────────────────────────────────
interface GoldenQuery {
  query: string;
  relevant: string[];
}

const GOLDEN: GoldenQuery[] = [
  { query: 'how do we validate a user login session token', relevant: ['c_auth'] },
  { query: 'database connection pool acquire and release', relevant: ['c_db'] },
  { query: 'redis cache invalidation ttl eviction', relevant: ['c_cache'] },
  { query: 'register an http route with middleware', relevant: ['c_route'] },
  { query: 'queue worker process job retry backoff', relevant: ['c_queue'] },
  { query: 'prometheus metrics counter histogram observe', relevant: ['c_metrics'] },
  // Multi-relevant: fusion must surface both the pool and the cache chunk.
  { query: 'connection pool sizing and cache ttl eviction', relevant: ['c_db', 'c_cache'] },
];

// ── Metrics ─────────────────────────────────────────────────────────────────
function recallAtK(ranked: string[], relevant: string[], k: number): number {
  const top = ranked.slice(0, k);
  const hit = relevant.filter((r) => top.includes(r)).length;
  return relevant.length ? hit / relevant.length : 0;
}

function reciprocalRank(ranked: string[], relevant: string[]): number {
  const idx = ranked.findIndex((id) => relevant.includes(id));
  return idx === -1 ? 0 : 1 / (idx + 1);
}

function ndcgAtK(ranked: string[], relevant: string[], k: number): number {
  const rel = new Set(relevant);
  let dcg = 0;
  ranked.slice(0, k).forEach((id, i) => {
    if (rel.has(id)) dcg += 1 / Math.log2(i + 2);
  });
  const ideal = relevant.slice(0, k);
  let idcg = 0;
  ideal.forEach((_, i) => {
    idcg += 1 / Math.log2(i + 2);
  });
  return idcg === 0 ? 0 : dcg / idcg;
}

function top1(ranked: string[], relevant: string[]): number {
  return relevant.includes(ranked[0] ?? '') ? 1 : 0;
}

interface EvalSummary {
  recall5: number;
  recall10: number;
  mrr: number;
  ndcg5: number;
  top1: number;
}

let dataRoot: string;
let engine: SearchEngine;

beforeAll(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), 'lms-eval-'));
  process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = dataRoot;
  process.env['LOCAL_VECTOR_SEARCH_DEFAULT_PROJECT'] = PROJECT;
  await seedLanceDb(dataRoot, PROJECT, CHUNKS, true);
  seedSqlite(dataRoot, PROJECT, CHUNKS);
  engine = new SearchEngine(fakeEmbedder);
});

afterAll(async () => {
  engine.close();
  await rm(dataRoot, { recursive: true, force: true });
});

function paramsFor(query: string, legs: RetrieveParams['legs'], alpha: number): RetrieveParams {
  return {
    query,
    projectPath: PROJECT,
    alpha,
    rrfK: 60,
    recencyWeight: 0.1,
    gapThreshold: 0.25,
    legs,
  };
}

async function runEval(legs: RetrieveParams['legs'], alpha: number): Promise<EvalSummary> {
  let r5 = 0;
  let r10 = 0;
  let mrr = 0;
  let ndcg = 0;
  let t1 = 0;
  for (const g of GOLDEN) {
    const outcome = await engine.retrieve(paramsFor(g.query, legs, alpha));
    const ranked = outcome.results.map((r) => r.row.chunk_id);
    r5 += recallAtK(ranked, g.relevant, 5);
    r10 += recallAtK(ranked, g.relevant, 10);
    mrr += reciprocalRank(ranked, g.relevant);
    ndcg += ndcgAtK(ranked, g.relevant, 5);
    t1 += top1(ranked, g.relevant);
  }
  const n = GOLDEN.length;
  return { recall5: r5 / n, recall10: r10 / n, mrr: mrr / n, ndcg5: ndcg / n, top1: t1 / n };
}

function report(label: string, s: EvalSummary): void {
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  // eslint-disable-next-line no-console
  console.log(
    `[eval] ${label.padEnd(16)} recall@5=${pct(s.recall5)} recall@10=${pct(s.recall10)} ` +
      `MRR=${s.mrr.toFixed(3)} nDCG@5=${s.ndcg5.toFixed(3)} top1=${pct(s.top1)}`,
  );
}

describe('retrieval eval harness (deterministic ranking regression)', () => {
  it('hybrid (alpha=0.65) meets the ranking baseline', async () => {
    const s = await runEval('hybrid', 0.65);
    report('hybrid', s);
    // Every relevant chunk must be reachable in the top 5 for this corpus.
    expect(s.recall5).toBeGreaterThanOrEqual(0.99);
    expect(s.recall10).toBeGreaterThanOrEqual(0.99);
    // The intended chunk should almost always rank first.
    expect(s.top1).toBeGreaterThanOrEqual(0.85);
    expect(s.mrr).toBeGreaterThanOrEqual(0.85);
    expect(s.ndcg5).toBeGreaterThanOrEqual(0.85);
  });

  it('keyword-only leg (alpha=0) surfaces exact-term matches', async () => {
    const s = await runEval('keyword', 0);
    report('keyword-only', s);
    expect(s.recall5).toBeGreaterThanOrEqual(0.85);
  });

  it('semantic-only leg (alpha=1) surfaces vector matches', async () => {
    const s = await runEval('semantic', 1);
    report('semantic-only', s);
    // The multi-relevant query maps to a single basis vector, so semantic-only
    // recall is expected to be lower than hybrid; this floor guards the leg only.
    expect(s.recall5).toBeGreaterThanOrEqual(0.7);
  });
});
