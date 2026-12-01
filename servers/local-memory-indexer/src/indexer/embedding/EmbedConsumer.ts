import type Database from 'better-sqlite3';
import type * as lancedb from '@lancedb/lancedb';
import { ChunksQueueRepo, type ChunkQueueRow } from '../../storage/repositories/ChunksQueueRepo.js';
import { IndexRunsRepo } from '../../storage/repositories/IndexRunsRepo.js';
import { IndexStatsRepo } from '../../storage/repositories/IndexStatsRepo.js';
import { FingerprintsRepo } from '../../storage/repositories/FingerprintsRepo.js';
import { openChunksTable } from '../../storage/lancedb.js';
import { probeVectorDim, resolveEmbedModelFor, type BackendOption } from './EmbeddingBackendFactory.js';
import { createEmbeddingBackend } from './EmbeddingBackendFactory.js';
import { recordIndexProvenance } from './backendGuard.js';
import { OpenRouterEnricher, type EnrichResult } from '../enrichment/OpenRouterEnricher.js';
import type { EmbeddingBackend } from './EmbeddingBackend.js';
import { SCHEMA_VERSION } from '../../constants.js';
import { getConfig } from '../../config.js';
import { IndexerError, ErrorCode } from '../../errors/codes.js';
import { withLanceDbRetry, isLockError } from '../../errors/retry.js';
import { assertSchemaVersion } from '../../storage/lancedb.js';
import { rootLogger } from '@agent-forge/local-memory-shared';

// ── LanceDB record builder ────────────────────────────────────────────────────

interface AstMeta {
  language?: string;
  node_type?: string;
  class_name?: string;
  function_name?: string;
  symbol_path?: string;
}

function buildRecord(
  chunk: ChunkQueueRow,
  vector: number[],
  enrichResult: { summary: string; tags: string[] } | null,
  text: string,
  mtimeNs: bigint,
): Record<string, unknown> {
  let meta: AstMeta = {};
  try { meta = JSON.parse(chunk.ast_metadata ?? '{}') as AstMeta; } catch { /* noop */ }

  return {
    chunk_id:         chunk.chunk_id,
    project_path:     chunk.project_path,
    file_path:        chunk.file_path,
    start_line:       chunk.start_line ?? 0,
    end_line:         chunk.end_line ?? 0,
    text,
    raw_text:         chunk.raw_text ?? '',
    vector:           Float32Array.from(vector),
    language:         meta.language ?? '',
    node_type:        meta.node_type ?? '',
    class_name:       meta.class_name ?? '',
    function_name:    meta.function_name ?? '',
    symbol_path:      meta.symbol_path ?? '',
    content_hash:     chunk.content_hash ?? '',
    mtime_ns:         mtimeNs,
    last_commit_hash: '',
    tags:             enrichResult?.tags ?? [],
    summary:          enrichResult?.summary ?? '',
    schema_version:   SCHEMA_VERSION,
    indexed_at:       BigInt(Date.now()),
  };
}

// ── Consumer options & stats ─────────────────────────────────────────────────

export interface ConsumerOptions {
  backend?: BackendOption;
  /** Model of the preflighted backend, recorded as index provenance. */
  embedModel?: string;
  /** Vector dimension already probed during preflight — avoids a second probe call. */
  vectorDim?: number;
  batchSize?: number;
  enrich?: boolean;
  /** Verifies that this run still owns the project lease before it reads or writes. */
  assertLease?: () => void;
}

export interface ConsumerStats {
  chunks_embedded: number;
  chunks_errored: number;
  batches_processed: number;
  backend_used: 'openrouter';
  paused: boolean;
  interrupted: boolean;
  final_status: 'completed' | 'paused' | 'interrupted';
  remaining_errors: number;
}

// ── EmbedConsumer ─────────────────────────────────────────────────────────────

export class EmbedConsumer {
  private pauseRequested = false;
  private pausePromise: Promise<void> | null = null;
  private pauseResolve: (() => void) | null = null;
  private activeBackend: EmbeddingBackend | null = null;

  private readonly chunks:  ChunksQueueRepo;
  private readonly runs:    IndexRunsRepo;
  private readonly stats:   IndexStatsRepo;
  private readonly fps:     FingerprintsRepo;
  private readonly mtimeCache = new Map<string, bigint>();

  constructor(
    private readonly db: Database.Database,
    private readonly projectPath: string,
    /** Inject a pre-built backend (used in tests to avoid Ollama dependency). */
    private readonly _backendOverride?: EmbeddingBackend,
  ) {
    this.chunks = new ChunksQueueRepo(db);
    this.runs   = new IndexRunsRepo(db);
    this.stats  = new IndexStatsRepo(db);
    this.fps    = new FingerprintsRepo(db);
  }

  /** Signal the loop to stop after the current batch completes. */
  requestPause(): void {
    if (this.pauseRequested) return;
    this.pauseRequested = true;
    this.activeBackend?.cancel?.();
    if (!this.pausePromise) {
      this.pausePromise = new Promise<void>((resolve) => {
        this.pauseResolve = resolve;
      });
    }
  }

  /** Resolves once pause takes effect (current batch finished or loop exited). */
  waitForPause(): Promise<void> {
    return this.pausePromise ?? Promise.resolve();
  }

  private resolvePauseWaiters(): void {
    this.pauseResolve?.();
    this.pauseResolve = null;
    this.pausePromise = null;
  }

  async run(runId: string, opts: ConsumerOptions = {}): Promise<ConsumerStats> {
    const cfg = getConfig();
    const log = rootLogger.child({ run_id: runId, phase: 'embedding' });
    const runStart = Date.now();

    const result: ConsumerStats = {
      chunks_embedded: 0,
      chunks_errored:  0,
      batches_processed: 0,
      backend_used: 'openrouter',
      paused: false,
      interrupted: false,
      final_status: 'completed',
      remaining_errors: 0,
    };
    let leaseLost = false;
    const assertLease = () => {
      if (!opts.assertLease) return;
      try {
        opts.assertLease();
      } catch (err) {
        leaseLost = true;
        throw err;
      }
    };

    try {

    // Resolve backend and probe vector dimension
    let backend: EmbeddingBackend;
    try {
      assertLease();
      backend = this._backendOverride ?? await createEmbeddingBackend({ backend: opts.backend });
      assertLease();
    } catch (err) {
      if (leaseLost) throw err;
      result.interrupted = true;
      result.final_status = 'interrupted';
      assertLease();
      this.runs.update(runId, {
        status: 'interrupted',
        error: err instanceof Error ? err.message : String(err),
        updated_at: Date.now(),
      });
      throw new IndexerError(
        ErrorCode.EMBEDDING_BACKEND_UNAVAILABLE,
        err instanceof Error ? err.message : String(err),
      );
    }
    this.activeBackend = backend;
    result.backend_used = backend.name;

    let vectorDim: number;
    try {
      vectorDim = opts.vectorDim ?? (await probeVectorDim(backend));
    } catch (err) {
      assertLease();
      throw err;
    }
    assertLease();
    const batchSize = opts.batchSize ?? backend.batchSize;
    const embedModel =
      backend.model ?? opts.embedModel ?? resolveEmbedModelFor(cfg);

    // Open LanceDB table (create with correct dims if new)
    let table: lancedb.Table;
    try {
      assertLease();
      table = await withLanceDbRetry(() => {
        assertLease();
        return openChunksTable(this.projectPath, vectorDim, assertLease);
      });
      assertLease();
    } catch (err) {
      if (leaseLost) throw err;
      assertLease();
      this.runs.update(runId, { status: 'interrupted', error: String(err), updated_at: Date.now() });
      result.interrupted = true;
      result.final_status = 'interrupted';
      return result;
    }

    assertLease();
    const vectorField = (await table.schema()).fields.find((field) => field.name === 'vector');
    assertLease();
    const tableDim = (vectorField?.type as { listSize?: number } | undefined)?.listSize;
    if (tableDim !== vectorDim) {
      const error = `LanceDB vector dimension ${String(tableDim)} does not match embedding dimension ${vectorDim}`;
      assertLease();
      this.runs.update(runId, { status: 'interrupted', error, updated_at: Date.now() });
      result.interrupted = true;
      result.final_status = 'interrupted';
      return result;
    }

    // Optional enricher
    const enricher =
      opts.enrich !== false
        ? new OpenRouterEnricher(cfg.enrichModel)
        : null;

    assertLease();
    this.runs.update(runId, {
      status: 'running',
      backend_used: backend.name,
      updated_at: Date.now(),
    });

    assertLease();
    let currentVectorCount = this.chunks.countEmbedded(this.projectPath);

    // Retry batches left in error by an earlier process/run. A failed batch is
    // attempted at most once per run and remains eligible on the next start.
    assertLease();
    this.db.prepare(`UPDATE chunks_queue SET embedding_status = 'pending', updated_at = ? WHERE project_path = ? AND embedding_status = 'error'`).run(Date.now(), this.projectPath);

    // ── Main loop ────────────────────────────────────────────────────────────
    const maxConsecutiveErrors = 3;
    let consecutiveErrors = 0;
    /** Chunks that came back without summary/tags despite enrichment being enabled. */
    let enrichMisses = 0;

    while (true) {
      assertLease();
      if (this.pauseRequested) {
        assertLease();
        this.runs.update(runId, { status: 'paused', updated_at: Date.now() });
        result.paused = true;
        this.resolvePauseWaiters();
        break;
      }

      const batch = this.chunks.getPendingBatch(this.projectPath, batchSize);
      if (batch.length === 0) break; // all embedded

      log.info('processing batch', {
        batch_size: batch.length,
        batches_processed: result.batches_processed,
        chunks_embedded_so_far: result.chunks_embedded,
        backend: backend.name,
      });

      try {
        const enrichResults = await this.enrichBatch(batch, enricher, cfg.enrichConcurrency);
        assertLease();
        if (enricher) enrichMisses += enrichResults.filter((r) => r === null).length;
        const texts = batch.map((chunk, i) => {
          const fresh = enrichResults[i]?.enriched_text;
          return fresh ?? chunk.enriched_text ?? chunk.raw_text ?? '';
        });
        const vectors = await this.embedBatch(texts, backend, { timeoutMs: 60_000 });
        assertLease();
        this.validateVectors(vectors, texts.length, vectorDim);
        assertLease();
        await this.upsertBatch(table, batch, vectors, enrichResults, texts, assertLease);
        assertLease();
        assertLease();
        this.persistEnrichedText(batch, enrichResults);
        assertLease();
        this.markEmbedded(batch, result.chunks_embedded);

        // Record what produced these vectors as soon as any land, so a run that
        // is later interrupted still leaves the index's provenance known.
        if (result.chunks_embedded === 0) {
          assertLease();
          recordIndexProvenance(this.db, this.projectPath, backend.name, embedModel, vectorDim);
        }

        result.chunks_embedded    += batch.length;
        result.batches_processed  += 1;
        consecutiveErrors = 0;

        const elapsedSec = (Date.now() - runStart) / 1000;
        const throughput = elapsedSec > 0 ? Math.round(result.chunks_embedded / elapsedSec * 10) / 10 : 0;
        log.info('batch embedded', {
          batch_size:             batch.length,
          chunks_embedded_total:  result.chunks_embedded,
          batches_processed:      result.batches_processed,
          throughput_chunks_per_sec: throughput,
          backend:                backend.name,
        });

        assertLease();
        this.runs.update(runId, {
          chunks_embedded: result.chunks_embedded,
          updated_at: Date.now(),
        });
        currentVectorCount += batch.length;
        assertLease();
        this.stats.setVectorCount(this.projectPath, currentVectorCount);

        if (this.pauseRequested) {
          assertLease();
          this.runs.update(runId, { status: 'paused', updated_at: Date.now() });
          result.paused = true;
          break;
        }
      } catch (err) {
        if (leaseLost) throw err;
        const ids = batch.map((c) => c.chunk_id);
        assertLease();
        this.chunks.markError(ids);
        result.chunks_errored += batch.length;
        result.batches_processed += 1;
        consecutiveErrors++;

        const errorMsg = err instanceof Error ? err.message : String(err);
        const warnings = JSON.parse(
          (this.runs.getById(runId)?.warnings ?? '[]') as string,
        ) as string[];
        warnings.push(`batch error: ${errorMsg}`);
        assertLease();
        this.runs.update(runId, { warnings: JSON.stringify(warnings), updated_at: Date.now() });

        // DATABASE_LOCKED after all retries → interrupt
        if (isLockError(err)) {
          log.error('batch failed: DATABASE_LOCKED, interrupting run', { warning_count: result.chunks_errored });
          assertLease();
          this.runs.update(runId, { status: 'interrupted', error: errorMsg, updated_at: Date.now() });
          result.interrupted = true;
          return result;
        }

        if (this.pauseRequested && errorMsg.includes('Embedding cancelled')) {
          assertLease();
          this.runs.update(runId, { status: 'paused', updated_at: Date.now() });
          result.paused = true;
          break;
        }

        log.warn('batch failed', { consecutive: consecutiveErrors, max: maxConsecutiveErrors, error: errorMsg });

        // Too many consecutive failures → stop. Never switch backends here:
        // the index is bound to one vector space, so finishing the run on a
        // different model would silently corrupt it. The run stops with the real
        // reason and the caller decides what to do.
        if (consecutiveErrors >= maxConsecutiveErrors) {
          const stopMsg =
            `Embedding stopped after ${consecutiveErrors} consecutive failed batches on backend ` +
            `"${backend.name}" (model "${embedModel}"). Last error: ${errorMsg}. ` +
            'No other backend was substituted — that would mix incompatible vector spaces. ' +
            'Fix the backend and resume this run, or start a new run once it is healthy.';
          log.error('max consecutive errors reached, interrupting run', {
            backend: backend.name,
            consecutive: consecutiveErrors,
            error: errorMsg,
          });
          assertLease();
          this.runs.update(runId, { status: 'interrupted', error: stopMsg, updated_at: Date.now() });
          result.interrupted = true;
          return result;
        }
      }
    }

    // Enrichment is preflighted before the run, so misses here mean it degraded
    // partway through. Surface it as a warning rather than letting the run look clean.
    if (enrichMisses > 0) {
      const warning =
        `enrichment produced no summary/tags for ${enrichMisses} chunk(s) - those chunks were embedded from raw text only ` +
        `(model "${cfg.enrichModel}" via OpenRouter at ${cfg.openrouterBaseUrl})`;
      log.warn('enrichment degraded during run', { enrich_misses: enrichMisses, model: cfg.enrichModel });
      const warnings = JSON.parse((this.runs.getById(runId)?.warnings ?? '[]') as string) as string[];
      warnings.push(warning);
      assertLease();
      this.runs.update(runId, { warnings: JSON.stringify(warnings), updated_at: Date.now() });
    }

    if (!result.interrupted && !result.paused) {
      assertLease();
      result.remaining_errors = this.countErrors();
      if (result.remaining_errors > 0) {
        const error = `Embedding stopped with ${result.remaining_errors} unresolved chunk error(s); resume the run to retry them.`;
        result.interrupted = true;
        result.final_status = 'interrupted';
        assertLease();
        this.runs.update(runId, { status: 'interrupted', error, updated_at: Date.now() });
      } else {
        result.final_status = result.paused ? 'paused' : 'completed';
        assertLease();
        this.runs.update(runId, { status: result.final_status, updated_at: Date.now() });
      }
    }

    return result;
    } catch (err) {
      result.interrupted = true;
      result.final_status = 'interrupted';
      if (leaseLost) throw err;
      const error = err instanceof Error ? err.message : String(err);
      assertLease();
      this.runs.update(runId, { status: 'interrupted', error, updated_at: Date.now() });
      throw err;
    } finally {
      this.activeBackend = null;
      this.resolvePauseWaiters();
      if (!leaseLost) {
        result.remaining_errors = this.countErrors();
        if (result.remaining_errors > 0) {
          result.interrupted = true;
          result.paused = false;
          result.final_status = 'interrupted';
          const error = `Embedding stopped with ${result.remaining_errors} unresolved chunk error(s); resume the run to retry them.`;
          assertLease();
          this.runs.update(runId, { status: 'interrupted', error, updated_at: Date.now() });
        } else {
          result.final_status = result.interrupted ? 'interrupted' : result.paused ? 'paused' : 'completed';
        }
      }
    }
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  private async enrichBatch(
    batch: ChunkQueueRow[],
    enricher: OpenRouterEnricher | null,
    concurrency: number,
  ): Promise<(EnrichResult | null)[]> {
    if (!enricher) return batch.map(() => null);

    const results = new Array(batch.length).fill(null);
    let currentIndex = 0;
    const worker = async () => {
      while (currentIndex < batch.length) {
        const index = currentIndex++;
        const chunk = batch[index]!;
        let meta = {};
        try { meta = JSON.parse(chunk.ast_metadata ?? '{}'); } catch { /* noop */ }
        const r = await enricher.enrich(chunk.raw_text ?? '', meta as never);
        results[index] = r;
      }
    };

    const workers = Array.from(
      { length: Math.min(concurrency, batch.length) },
      () => worker()
    );
    await Promise.all(workers);

    return results as any;
  }

  private persistEnrichedText(batch: ChunkQueueRow[], enrichResults: (unknown | null)[]): void {
    const updates = batch.flatMap((chunk, index) => {
      const enrichedText = (enrichResults[index] as { enriched_text?: string } | null)?.enriched_text;
      return enrichedText ? [{ chunkId: chunk.chunk_id, enrichedText }] : [];
    });
    this.chunks.setEnrichedTextBatch(updates);
  }

  private async embedBatch(
    texts: string[],
    backend: EmbeddingBackend,
    opts?: { timeoutMs?: number },
  ): Promise<number[][]> {
    return backend.embed(texts, opts);
  }

  private validateVectors(vectors: number[][], expectedCount: number, expectedDim: number): void {
    if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
      throw new Error(`Embedding backend returned ${Array.isArray(vectors) ? vectors.length : 'invalid'} vectors for ${expectedCount} texts`);
    }
    if (!Number.isInteger(expectedDim) || expectedDim <= 0) {
      throw new Error(`Invalid expected embedding dimension: ${expectedDim}`);
    }
    vectors.forEach((vector, index) => {
      if (!Array.isArray(vector) || vector.length !== expectedDim || vector.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
        throw new Error(`Embedding vector ${index} must contain ${expectedDim} finite numbers`);
      }
    });
  }

  private countErrors(): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM chunks_queue WHERE project_path = ? AND embedding_status = 'error'`).get(this.projectPath) as { n: number };
    return row.n;
  }

  private async upsertBatch(
    table: lancedb.Table,
    batch: ChunkQueueRow[],
    vectors: number[][],
    enrichResults: (unknown | null)[],
    texts: string[],
    assertLease: () => void,
  ): Promise<void> {
    // Schema guard before every write batch (spec §5.2)
    assertSchemaVersion(SCHEMA_VERSION);

    const records = batch.map((chunk, i) => {
      const enriched = enrichResults[i] as { summary: string; tags: string[] } | null;
      const mtimeNs  = this.getMtimeNs(chunk.file_path);
      return buildRecord(chunk, vectors[i]!, enriched, texts[i]!, mtimeNs);
    });

    await withLanceDbRetry(async () => {
      assertLease();
      await table
        .mergeInsert('chunk_id')
        .whenMatchedUpdateAll()
        .whenNotMatchedInsertAll()
        .execute(records);
    });
  }

  private markEmbedded(batch: ChunkQueueRow[], _prevEmbedded: number): void {
    this.chunks.markEmbedded(batch.map((c) => c.chunk_id));
  }

  private getMtimeNs(filePath: string): bigint {
    if (this.mtimeCache.has(filePath)) return this.mtimeCache.get(filePath)!;
    const fp = this.fps.getByPath(this.projectPath, filePath);
    const ns = BigInt(fp?.mtime_ns ?? 0);
    this.mtimeCache.set(filePath, ns);
    return ns;
  }
}
