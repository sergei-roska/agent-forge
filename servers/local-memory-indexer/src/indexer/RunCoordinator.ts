import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from '../storage/sqlite.js';
import { openChunksTable } from '../storage/lancedb.js';
import { IndexRunsRepo } from '../storage/repositories/IndexRunsRepo.js';
import { IndexStatsRepo } from '../storage/repositories/IndexStatsRepo.js';
import { ChunksQueueRepo } from '../storage/repositories/ChunksQueueRepo.js';
import { scanProject } from './scanner/FileScanner.js';
import { FingerprintDiffer } from './scanner/FingerprintDiffer.js';
import { ChunkerDispatcher } from './chunking/ChunkerDispatcher.js';
import { EmbedConsumer } from './embedding/EmbedConsumer.js';
import {
  probeVectorDim,
  createEmbeddingBackend,
  probeBackendCapabilities,
  resolveEmbedModelFor,
  describeBackend,
  getOptimalBatchSize,
  type ResolvedBackend,
} from './embedding/EmbeddingBackendFactory.js';
import {
  gateBackendAgainstIndex,
  assertPreflightMatchesIndex,
  readExistingIndexFacts,
} from './embedding/backendGuard.js';
import { OpenRouterEnricher } from './enrichment/OpenRouterEnricher.js';
import type { EmbeddingBackend } from './embedding/EmbeddingBackend.js';
import { IvfRebuild } from './optimization/IvfRebuild.js';
import { ConcurrencyLock } from './ConcurrencyLock.js';
import { reconcileIndex } from './IndexReconciler.js';
import { getConfig } from '../config.js';
import {
  SCHEMA_VERSION,
  DEFAULT_OPENROUTER_EMBED_MODEL,
  NOMINAL_VECTOR_DIMS,
  LOCK_TTL_MS,
} from '../constants.js';
import type { StartIndexingInput, StartIndexingOutput } from '../contracts/startIndexing.schema.js';
import type { PauseIndexingOutput } from '../contracts/pauseIndexing.schema.js';
import type { ResumeIndexingOutput } from '../contracts/resumeIndexing.schema.js';
import type { GetIndexingStatusOutput } from '../contracts/getIndexingStatus.schema.js';
import { IndexerError, LeaseLostError, ErrorCode } from '../errors/codes.js';
import { rootLogger } from '../observability/logger.js';
import { projectDataRoot, resolveProjectIdentity } from '../storage/paths.js';

// ── Priority mapping ──────────────────────────────────────────────────────────

const PRIORITY_MAP: Record<string, number> = {
  user_focus: 3,
  recent:     2,
  background: 1,
};

// ── Progress bar ──────────────────────────────────────────────────────────────

function buildProgressBar(percent: number, width = 20): string {
  const clamped = Math.max(0, Math.min(100, percent));
  const filled  = Math.floor((clamped / 100) * width);
  const hasArrow = filled < width;
  const arrow   = hasArrow ? '>' : '';
  const empty   = width - filled - (hasArrow ? 1 : 0);
  return `[${'='.repeat(filled)}${arrow}${' '.repeat(Math.max(0, empty))}] ${Math.round(clamped)}%`;
}

// ── Backend preflight ─────────────────────────────────────────────────────────

const coordinatorLog = rootLogger.child({ component: 'RunCoordinator' });

function canonicalProjectPath(projectPath: string): string {
  if (!path.isAbsolute(projectPath) || projectPath.includes('\0')) {
    throw new IndexerError(ErrorCode.PATH_TRAVERSAL, 'project_path must be an absolute path without null bytes.');
  }
  const normalized = path.resolve(projectPath);
  const withoutTrailingSlash = projectPath.replace(/\/+$/, '') || path.parse(projectPath).root;
  if (normalized !== withoutTrailingSlash) {
    throw new IndexerError(ErrorCode.PATH_TRAVERSAL, 'project_path contains a path traversal segment.');
  }
  return normalized;
}

/**
 * A backend that has been proven healthy before the run was reported as started.
 * Built once in start() and handed to the pipeline so the run never has to
 * re-select a backend — re-selection is what used to allow a silent switch.
 */
interface BackendPreflight {
  backend: EmbeddingBackend;
  name: ResolvedBackend;
  model: string;
  vectorDim: number;
}

// ── RunCoordinator ────────────────────────────────────────────────────────────

export class RunCoordinator {
  private readonly lock = new ConcurrencyLock();
  private readonly leaseHeartbeats = new Map<string, NodeJS.Timeout>();
  private readonly lostLeases = new Set<string>();
  private readonly pauseWaiters = new Map<string, Set<() => void>>();
  /** runId → active EmbedConsumer (for pause support) */
  private readonly activeConsumers = new Map<string, EmbedConsumer>();
  /** runId → projectPath (for getStatus without projectPath) */
  private readonly runProjectIndex = new Map<string, string>();
  /** backend_used → capabilities (prevent warmup on every status poll) */
  private readonly capabilitiesCache = new Map<string, GetIndexingStatusOutput['backend_capabilities']>();

  // ── Public API ─────────────────────────────────────────────────────────────

  async start(opts: StartIndexingInput): Promise<StartIndexingOutput> {
    const projectPath = canonicalProjectPath(opts.project_path);
    const storageProjectPath = resolveProjectIdentity(projectPath);
    const phases = opts.phases ?? ['discovery', 'embedding'];
    if (phases.length === 0) throw new IndexerError(ErrorCode.PROJECT_PATH_REQUIRED, 'At least one indexing phase is required.');
    if (opts.batch_size !== undefined && (!Number.isInteger(opts.batch_size) || opts.batch_size <= 0)) {
      throw new IndexerError(ErrorCode.PROJECT_PATH_REQUIRED, 'batch_size must be a positive integer.');
    }
    if (opts.max_file_size_kb !== undefined && (!Number.isInteger(opts.max_file_size_kb) || opts.max_file_size_kb <= 0)) {
      throw new IndexerError(ErrorCode.PROJECT_PATH_REQUIRED, 'max_file_size_kb must be a positive integer.');
    }
    const runId = randomUUID();
    const lockResult = this.lock.reserve(projectPath, runId);
    if (!lockResult.acquired) {
      return {
        run_id:           lockResult.existing_run_id,
        status:           'already_running',
        project_path:     storageProjectPath,
        phases:           opts.phases ?? ['discovery', 'embedding'],
        message:          `Indexing already running (run_id: ${lockResult.existing_run_id}, age: ${lockResult.lock_age_seconds}s).`,
        lock_owner:       lockResult.existing_run_id,
        lock_age_seconds: lockResult.lock_age_seconds,
      };
    }
    const heartbeat = setInterval(() => {
      try {
        if (!this.lock.heartbeat(projectPath, runId)) this.lostLeases.add(runId);
      } catch (err) {
        this.lostLeases.add(runId);
        coordinatorLog.warn('project lease heartbeat failed', { run_id: runId, error: err instanceof Error ? err.message : String(err) });
      }
    }, Math.max(1000, Math.floor(LOCK_TTL_MS / 3)));
    heartbeat.unref?.();
    this.leaseHeartbeats.set(runId, heartbeat);

    let db: ReturnType<typeof openDb> | undefined;
    try {
      this.assertLease(projectPath, runId);
      db = openDb(storageProjectPath);
      if (lockResult.stale_owner) {
        this.assertLease(projectPath, runId);
        new IndexRunsRepo(db).update(lockResult.stale_owner, { status: 'interrupted', updated_at: Date.now() });
      }
      const orphan = new IndexRunsRepo(db).getActiveRun(storageProjectPath);
      if (orphan) {
        this.assertLease(projectPath, runId);
        new IndexRunsRepo(db).update(orphan.run_id, { status: 'interrupted', updated_at: Date.now() });
      }
      this.assertLease(projectPath, runId);
      new IndexRunsRepo(db).create({
        run_id: runId,
        project_path: storageProjectPath,
        phase: phases[0] ?? 'discovery',
        status: 'running',
        started_at: Date.now(),
        updated_at: Date.now(),
        schema_version: SCHEMA_VERSION,
        options_json: JSON.stringify({ ...opts, project_path: storageProjectPath }),
      });
    } catch (error) {
      try { db?.close(); } catch { /* database may not have opened */ }
      clearInterval(heartbeat);
      this.leaseHeartbeats.delete(runId);
      this.lock.release(projectPath, runId);
      this.lostLeases.delete(runId);
      throw error;
    }
    const runDb = db;

    // ── Backend gate + preflight ─────────────────────────────────────────────
    // The persistent lease and run row already exist, protecting this whole
    // asynchronous preflight window from another coordinator process.
    let preflight: BackendPreflight | undefined;

    if (phases.includes('embedding')) {
      try {
        // Throws BACKEND_INDEX_MISMATCH when the backend disagrees with the index.
        await gateBackendAgainstIndex(runDb, storageProjectPath);
        this.assertLease(projectPath, runId);

        preflight = await this._preflightBackend(opts.batch_size);
        this.assertLease(projectPath, runId);
        // Re-check with the probed model and dimension, which the pre-start gate
        // could only guess at. Catches a change within one provider before the
        // first write touches an already-populated incremental index.
        await assertPreflightMatchesIndex(runDb, storageProjectPath, {
          backend:   preflight.name,
          model:     preflight.model,
          vectorDim: preflight.vectorDim,
        });
        this.assertLease(projectPath, runId);
        if (opts.enrich !== false) {
          await this._preflightEnricher();
          this.assertLease(projectPath, runId);
        }
        if (preflight) {
          this.assertLease(projectPath, runId);
          new IndexRunsRepo(runDb).update(runId, { backend_used: preflight.name, updated_at: Date.now() });
        }
      } catch (e) {
        try {
          try {
            this.assertLease(projectPath, runId);
            new IndexRunsRepo(runDb).update(runId, {
              status: 'error', error: e instanceof Error ? e.message : String(e), updated_at: Date.now(),
            });
          } catch (persistErr) {
            if (!(persistErr instanceof LeaseLostError)) throw persistErr;
          }
        } finally {
          runDb.close();
          clearInterval(heartbeat);
          this.leaseHeartbeats.delete(runId);
          this.lock.release(projectPath, runId);
          this.lostLeases.delete(runId);
        }
        throw e;
      }
    }
    runDb.close();

    this.runProjectIndex.set(runId, storageProjectPath);

    // Fire-and-forget — tools return immediately
    this._runPipeline(runId, storageProjectPath, phases, opts, preflight).catch((err) => {
      let db2: ReturnType<typeof openDb> | undefined;
      try {
        try {
          this.assertLease(projectPath, runId);
          db2 = openDb(storageProjectPath);
          this.assertLease(projectPath, runId);
          new IndexRunsRepo(db2).update(runId, {
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
            updated_at: Date.now(),
          });
        } catch (persistErr) {
          if (!(persistErr instanceof LeaseLostError)) throw persistErr;
        }
      } catch (persistErr) {
        if (!(persistErr instanceof LeaseLostError) && !this.lostLeases.has(runId)) {
          coordinatorLog.error('failed to persist pipeline error', { run_id: runId, error: persistErr instanceof Error ? persistErr.message : String(persistErr) });
        }
      } finally {
        db2?.close();
      }
    }).finally(() => {
      this.lock.release(projectPath, runId);
      const leaseTimer = this.leaseHeartbeats.get(runId);
      if (leaseTimer) clearInterval(leaseTimer);
      this.leaseHeartbeats.delete(runId);
      this.activeConsumers.delete(runId);
      this.resolvePauseWaiter(runId);
      // Keep ownership-loss evidence alive until all pipeline error handling is drained.
      this.lostLeases.delete(runId);
    });

    return {
      run_id:       runId,
      status:       'started',
      project_path: storageProjectPath,
      phases,
      ...(preflight ? { backend: preflight.name, embed_model: preflight.model } : {}),
      message:      preflight
        ? `Indexing started on ${describeBackend(preflight.model)}. Poll with get_indexing_status(run_id: "${runId}").`
        : `Indexing started. Poll with get_indexing_status(run_id: "${runId}").`,
    };
  }

  async pause(runId: string): Promise<PauseIndexingOutput> {
    const consumer    = this.activeConsumers.get(runId);
    const projectPath = this.runProjectIndex.get(runId);

    if (!projectPath) {
      return {
        run_id:                runId,
        status:                'not_found',
        chunks_embedded_so_far: 0,
        chunks_remaining:       0,
        message:               `No run found for run_id: ${runId}`,
      };
    }

    const db       = openDb(projectPath);
    const run      = new IndexRunsRepo(db).getById(runId);
    const embedded = run?.chunks_embedded ?? 0;
    const pending  = new ChunksQueueRepo(db).countPending(projectPath);
    db.close();

    if (!run) {
      return {
        run_id: runId,
        status: 'not_found',
        chunks_embedded_so_far: 0,
        chunks_remaining: pending,
        message: `No run found for run_id: ${runId}`,
      };
    }

    if (run.status === 'paused') {
      return {
        run_id: runId,
        status: 'already_paused',
        chunks_embedded_so_far: embedded,
        chunks_remaining: pending,
        message: 'Run is already paused.',
      };
    }

    if (!consumer) {
      if (run.status === 'running') {
        const pauseDb = openDb(projectPath);
        new IndexRunsRepo(pauseDb).update(runId, { pause_requested: 1, updated_at: Date.now() });
        pauseDb.close();
        await new Promise<void>((resolve) => {
          const waiters = this.pauseWaiters.get(runId) ?? new Set<() => void>();
          waiters.add(resolve);
          this.pauseWaiters.set(runId, waiters);
        });
      }
      const finalDb = openDb(projectPath);
      const finalRun = new IndexRunsRepo(finalDb).getById(runId);
      finalDb.close();
      return {
        run_id: runId,
        status: finalRun?.status === 'paused' ? 'paused' : 'not_found',
        chunks_embedded_so_far: embedded,
        chunks_remaining: pending,
        message: finalRun?.status === 'paused'
          ? 'Run paused at the current phase boundary. Resume with resume_indexing.'
          : 'Run ended before it could pause.',
      };
    }

    consumer.requestPause();
    await consumer.waitForPause();

    const db2 = openDb(projectPath);
    const updated = new IndexRunsRepo(db2).getById(runId);
    const embeddedNow = updated?.chunks_embedded ?? embedded;
    const pendingNow  = new ChunksQueueRepo(db2).countPending(projectPath);
    db2.close();

    return {
      run_id:                 runId,
      status:                 updated?.status === 'paused' ? 'paused' : 'not_found',
      chunks_embedded_so_far: embeddedNow,
      chunks_remaining:       pendingNow,
      message:                updated?.status === 'paused' ? 'Embedding paused after current batch. Resume with resume_indexing.' : 'Run ended before pause completed.',
    };
  }

  async resume(runId: string, projectPath?: string): Promise<ResumeIndexingOutput> {
    let resolvedProject = resolveProjectIdentity(
      projectPath ?? this.runProjectIndex.get(runId) ?? getConfig().defaultProjectPath,
    );

    const db = openDb(resolvedProject);
    let run = new IndexRunsRepo(db).getById(runId);
    db.close();

    if (!run && projectPath == null) {
      throw new IndexerError(
        ErrorCode.RUN_NOT_FOUND,
        `No run found for run_id: ${runId}. Provide project_path to resume after restart.`,
      );
    }

    if (!run) {
      throw new IndexerError(ErrorCode.RUN_NOT_FOUND, `No run found for run_id: ${runId} in ${resolvedProject}`);
    }

    // Use the persisted identity so subsequent queue queries match stored rows.
    resolvedProject = run.project_path;

    const db2 = openDb(resolvedProject);
    const pending = new ChunksQueueRepo(db2).countPending(resolvedProject);
    db2.close();

    if (run.status !== 'paused') {
      return {
        run_id: runId,
        status: 'not_paused',
        project_path: resolvedProject,
        chunks_remaining: pending,
        message: `Run is "${run.status ?? 'unknown'}", not paused. Use start_indexing to begin a new run.`,
      };
    }

    let savedOptions: Partial<StartIndexingInput> = {};
    if (run.options_json) {
      try { savedOptions = JSON.parse(run.options_json) as Partial<StartIndexingInput>; }
      catch { /* older or malformed rows use the safe defaults below */ }
    }
    const originalPhases = savedOptions.phases ?? ['discovery', 'embedding'];
    const resumePhases = originalPhases.includes('embedding') ? ['embedding'] : ['discovery'];
    const startResult = await this.start({
      ...savedOptions,
      project_path: resolvedProject,
      phases: resumePhases,
      force: savedOptions.force ?? false,
      max_file_size_kb: savedOptions.max_file_size_kb ?? 512,
      priority: savedOptions.priority ?? 'background',
    } as StartIndexingInput);

    if (startResult.status === 'already_running') {
      return {
        run_id: startResult.run_id,
        status: 'already_running',
        project_path: resolvedProject,
        chunks_remaining: pending,
        message: startResult.message,
      };
    }

    return {
      run_id: startResult.run_id,
      status: 'resumed',
      project_path: resolvedProject,
      chunks_remaining: pending,
      message: `Embedding resumed (new run_id: ${startResult.run_id}). ${pending} chunks pending.`,
    };
  }

  async deleteProjectIndex(projectPath: string): Promise<{ status: 'deleted' | 'not_found'; root: string }> {
    const ownerId = `delete:${randomUUID()}`;
    const lockResult = this.lock.reserve(projectPath, ownerId);
    if (!lockResult.acquired) {
      throw new IndexerError(ErrorCode.CONCURRENT_INDEXING_REJECTED,
        `Cannot delete index while run ${lockResult.existing_run_id} owns the project lease.`);
    }
    try {
      const projectRoot = projectDataRoot(projectPath);
      // No per-project handles are opened here; the global lease stays present
      // while the project directory is removed, so a new start cannot race it.
      if (fs.existsSync(projectRoot)) {
        fs.rmSync(projectRoot, { recursive: true, force: true });
        return { status: 'deleted', root: projectRoot };
      }
      return { status: 'not_found', root: projectRoot };
    } finally {
      this.lock.release(projectPath, ownerId);
    }
  }

  private pauseRequested(runId: string, runsRepo: IndexRunsRepo): boolean {
    return Boolean(runsRepo.getById(runId)?.pause_requested);
  }

  private resolvePauseWaiter(runId: string): void {
    const waiters = this.pauseWaiters.get(runId);
    if (!waiters) return;
    this.pauseWaiters.delete(runId);
    for (const resolve of waiters) resolve();
  }

  private assertLease(projectPath: string, runId: string): void {
    if (this.lostLeases.has(runId)) {
      throw new LeaseLostError(`Project lease for run ${runId} was lost; stopping this pipeline before further writes.`, {
        run_id: runId,
      });
    }
    let owned = false;
    try {
      owned = this.lock.heartbeat(projectPath, runId);
    } catch (err) {
      coordinatorLog.warn('project lease check failed', {
        run_id: runId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (!owned) {
      this.lostLeases.add(runId);
      throw new LeaseLostError(`Project lease for run ${runId} was lost; stopping this pipeline before further writes.`, {
        run_id: runId,
      });
    }
  }

  async getStatus(runId?: string, projectPath?: string): Promise<GetIndexingStatusOutput> {
    // Resolve projectPath from in-memory index or from SQLite
    let resolvedProject = projectPath ? resolveProjectIdentity(projectPath) : undefined;
    let resolvedRunId   = runId;

    if (runId) {
      resolvedProject = this.runProjectIndex.get(runId) ?? resolvedProject;
    }

    if (!resolvedProject && !runId) {
      throw new IndexerError(ErrorCode.PROJECT_PATH_REQUIRED, 'Provide run_id or project_path.');
    }

    // Need a DB to read from — infer project_path from run if still unknown
    if (!resolvedProject) {
      // Last resort: scan all known projects for this run_id
      throw new IndexerError(ErrorCode.RUN_NOT_FOUND, `Cannot resolve project_path for run_id: ${runId}`);
    }

    const db  = openDb(resolvedProject);
    const repo = new IndexRunsRepo(db);

    const run = resolvedRunId
      ? repo.getById(resolvedRunId)
      : repo.getMostRecent(resolvedProject);

    if (!run) {
      db.close();
      throw new IndexerError(ErrorCode.RUN_NOT_FOUND, `No run found for ${resolvedRunId ?? resolvedProject}`);
    }

    resolvedProject = run.project_path;

    resolvedRunId = run.run_id;

    const chunksRepo = new ChunksQueueRepo(db);
    const statsRepo  = new IndexStatsRepo(db);

    const pending    = chunksRepo.countPending(resolvedProject);
    const embedded   = run.chunks_embedded ?? 0;
    const total      = (run.chunks_total_pending ?? 0) || (embedded + pending);
    const percent    = total > 0 ? Math.min(100, (embedded / total) * 100) : 0;

    const elapsedMs  = run.started_at ? Date.now() - run.started_at : 0;
    const elapsedSec = elapsedMs / 1000;
    const throughput = elapsedSec > 5 && embedded > 0 ? embedded / elapsedSec : 0;
    const eta        = throughput > 0 && pending > 0 ? Math.round(pending / throughput) : -1;

    const vectorCount = statsRepo.get(resolvedProject)?.vector_count ?? 0;
    const warnings    = JSON.parse((run.warnings ?? '[]') as string) as string[];

    // Expose what the existing vectors were built with, so a caller can pick a
    // compatible backend up front instead of learning it from a rejection.
    const facts = await readExistingIndexFacts(db, resolvedProject);
    let index_provenance: GetIndexingStatusOutput['index_provenance'];
    if (facts.meta) {
      index_provenance = {
        embed_backend:    facts.meta.embed_backend,
        embed_model:      facts.meta.embed_model,
        vector_dim:       facts.meta.vector_dim,
        unknown:          false,
        first_indexed_at: new Date(facts.meta.created_at).toISOString(),
        last_indexed_at:  new Date(facts.meta.updated_at).toISOString(),
      };
    } else if (facts.legacyUnknownProvenance) {
      index_provenance = {
        embed_backend: 'unknown',
        embed_model:   'unknown',
        vector_dim:    facts.vectorDim ?? 0,
        unknown:       true,
      };
    }

    db.close();

    let backend_capabilities: GetIndexingStatusOutput['backend_capabilities'];
    if (run.backend_used === 'openrouter') {
      if (this.capabilitiesCache.has(run.backend_used)) {
        backend_capabilities = this.capabilitiesCache.get(run.backend_used);
      } else {
        const defaultModel = DEFAULT_OPENROUTER_EMBED_MODEL;
        const nominalDim = NOMINAL_VECTOR_DIMS[defaultModel] ?? 4096;
        backend_capabilities = {
          name: 'openrouter',
          model: defaultModel,
          gpu_accelerated: false,
          max_batch_size: getOptimalBatchSize(),
          dimensions: facts.meta?.vector_dim ?? nominalDim,
          estimated_throughput: 'High (Cloud REST API)',
        };
        this.capabilitiesCache.set(run.backend_used, backend_capabilities);
      }
    }

    const phaseDetail =
      run.phase === 'embedding'
        ? `Embedding ${embedded}/${total} chunks (${run.backend_used ?? 'auto'})`
        : run.phase === 'discovery'
          ? `Scanning files ${run.files_parsed ?? 0}/${run.files_discovered ?? 0}`
          : undefined;

    return {
      run_id:        resolvedRunId,
      project_path:  resolvedProject,
      phase:         (run.phase ?? 'discovery') as GetIndexingStatusOutput['phase'],
      status:        (run.status ?? 'running') as GetIndexingStatusOutput['status'],
      progress: {
        files_discovered:        run.files_discovered  ?? 0,
        files_parsed:            run.files_parsed      ?? 0,
        files_total:             run.files_discovered  ?? 0,
        chunks_pending:          pending,
        chunks_embedded:         embedded,
        chunks_total:            total,
        percent_complete:        Math.round(percent * 10) / 10,
        progress_bar:            buildProgressBar(percent),
        eta_seconds:             eta,
        throughput_chunks_per_sec: Math.round(throughput * 10) / 10,
        phase_detail:            phaseDetail,
      },
      backend_used:   run.backend_used ?? undefined,
      backend_capabilities,
      index_provenance,
      enrich_enabled: undefined,
      started_at:     run.started_at ? new Date(run.started_at).toISOString() : '',
      updated_at:     run.updated_at ? new Date(run.updated_at).toISOString() : '',
      warnings,
      error:          run.error ?? undefined,
      schema_version: run.schema_version ?? SCHEMA_VERSION,
    };
  }

  // ── Backend preflight ──────────────────────────────────────────────────────

  /**
   * Builds and verifies the backend before the run is reported as started.
   *
   * Doing this synchronously is the point: an unavailable backend must reach the
   * caller as a failed tool call, not as a run that quietly pauses in the
   * background. Throws IndexerError(EMBEDDING_BACKEND_UNAVAILABLE) and never
   * substitutes a different backend.
   */
  private async _preflightBackend(
    batchSize?: number,
  ): Promise<BackendPreflight> {
    const model   = resolveEmbedModelFor();
    const backend = await createEmbeddingBackend({ batchSize });
    const vectorDim = await probeVectorDim(backend);

    coordinatorLog.info('backend preflight passed', {
      backend: 'openrouter',
      model:   backend.model ?? model,
      vector_dim: vectorDim,
    });

    const caps = await backend.getCapabilities();
    this.capabilitiesCache.set('openrouter', {
      name: caps.name,
      model: caps.model,
      gpu_accelerated: caps.gpuAccelerated,
      max_batch_size: caps.maxBatchSize,
      dimensions: vectorDim,
      estimated_throughput: caps.estimatedThroughput,
    });

    return { backend, name: 'openrouter', model: backend.model ?? model, vectorDim };
  }

  /**
   * Verifies the enrichment model before the run starts.
   */
  private async _preflightEnricher(): Promise<void> {
    const cfg = getConfig();
    const enricher = new OpenRouterEnricher(cfg.enrichModel);

    if (await enricher.isAvailable()) {
      coordinatorLog.info('enricher preflight passed', { model: cfg.enrichModel });
      return;
    }

    throw new IndexerError(
      ErrorCode.ENRICHMENT_BACKEND_UNAVAILABLE,
      `Enrichment model "${cfg.enrichModel}" is unavailable via OpenRouter (${cfg.openrouterBaseUrl}). ` +
        'Indexing was NOT started, because enrichment is enabled and failing it silently would ' +
        'produce an index with empty summaries and tags. Ensure OPENROUTER_API_KEY is configured ' +
        'or re-invoke start_indexing with enrich=false to index without them.',
      { enrich_model: cfg.enrichModel, openrouter_url: cfg.openrouterBaseUrl, opt_out: { enrich: false } },
    );
  }

  // ── Pipeline ───────────────────────────────────────────────────────────────

  private async _runPipeline(
    runId:       string,
    projectPath: string,
    phases:      string[],
    opts:        StartIndexingInput,
    preflight?:  BackendPreflight,
  ): Promise<void> {
    this.assertLease(projectPath, runId);
    const db        = openDb(projectPath);
    const runsRepo  = new IndexRunsRepo(db);
    const priority  = PRIORITY_MAP[opts.priority ?? 'background'] ?? 1;
    const log       = rootLogger.child({ run_id: runId });
    const cfg       = getConfig();
    const assertLease = () => this.assertLease(projectPath, runId);

    log.info('pipeline started', { project_path: projectPath, phases });

    try {
      // ── Phase 1: Discovery ───────────────────────────────────────────────
      if (phases.includes('discovery')) {
        assertLease();
        const t0 = Date.now();
        runsRepo.update(runId, { phase: 'discovery', status: 'running', updated_at: t0 });
        log.info('phase discovery started', { phase: 'discovery' });

        const files = await scanProject(projectPath, {
          maxFileSizeKb: opts.max_file_size_kb,
          includeGlobs:  opts.include_globs,
          excludeGlobs:  opts.exclude_globs,
          workerCount:   cfg.scanWorkers,
        });
        assertLease();

        runsRepo.update(runId, { files_discovered: files.length, updated_at: Date.now() });
        log.info('scan complete', { phase: 'discovery', files_discovered: files.length });

        const differ  = new FingerprintDiffer(db, projectPath, cfg.hashConcurrency);
        const diffs   = await differ.diff(files, opts.force ?? false, {
          includeGlobs: opts.include_globs,
          excludeGlobs: opts.exclude_globs,
          maxFileSizeKb: opts.max_file_size_kb,
        }, assertLease);
        assertLease();
        const pending = diffs.filter((d) => d.status !== 'up_to_date').length;
        const upToDate = diffs.length - pending;

        runsRepo.update(runId, { files_parsed: pending, updated_at: Date.now() });
        log.info('fingerprint diff complete', { phase: 'discovery', pending_parse: pending, up_to_date: upToDate });

        const dispatcher    = new ChunkerDispatcher(db, projectPath);
        const dispatchStats = await dispatcher.dispatch(runId, priority, assertLease);
        assertLease();
        await reconcileIndex(projectPath, db, assertLease);
        assertLease();

        runsRepo.update(runId, { chunks_created: dispatchStats.chunks_created, updated_at: Date.now() });
        log.info('chunking complete', {
          phase:          'discovery',
          duration_ms:    Date.now() - t0,
          files_processed: dispatchStats.files_processed,
          files_errored:  dispatchStats.files_errored,
          chunks_created: dispatchStats.chunks_created,
          warning_count:  dispatchStats.warnings.length,
        });

        if (this.pauseRequested(runId, runsRepo)) {
          runsRepo.update(runId, { status: 'paused', pause_requested: 0, updated_at: Date.now() });
          this.resolvePauseWaiter(runId);
          return;
        }
      }

      // ── Phase 2: Embedding ───────────────────────────────────────────────
      if (phases.includes('embedding')) {
        assertLease();
        if (this.pauseRequested(runId, runsRepo)) {
          runsRepo.update(runId, { status: 'paused', pause_requested: 0, updated_at: Date.now() });
          this.resolvePauseWaiter(runId);
          return;
        }
        const t0 = Date.now();
        runsRepo.update(runId, { phase: 'embedding', updated_at: t0 });

        const chunksRepo   = new ChunksQueueRepo(db);
        const totalPending = chunksRepo.countPending(projectPath);
        runsRepo.update(runId, { chunks_total_pending: totalPending, updated_at: Date.now() });
        log.info('phase embedding started', { phase: 'embedding', chunks_total_pending: totalPending });

        // The preflighted backend is handed over directly — the consumer must not
        // resolve a backend of its own, or a run could change vector space midway.
        const consumer = new EmbedConsumer(db, projectPath, preflight?.backend);
        this.activeConsumers.set(runId, consumer);
        if (this.pauseRequested(runId, runsRepo)) consumer.requestPause();

        const consumerStats = await consumer.run(runId, {
          backend:   preflight?.name ?? 'openrouter',
          embedModel: preflight?.model,
          vectorDim: preflight?.vectorDim,
          batchSize: opts.batch_size,
          enrich:    opts.enrich ?? true,
          assertLease,
        });
        assertLease();

        runsRepo.update(runId, {
          backend_used:    consumerStats.backend_used,
          chunks_embedded: consumerStats.chunks_embedded,
          updated_at:      Date.now(),
        });
        await reconcileIndex(projectPath, db, assertLease);
        assertLease();

        const embeddingDuration = Date.now() - t0;
        log.info('embedding complete', {
          phase:           'embedding',
          duration_ms:     embeddingDuration,
          chunks_embedded: consumerStats.chunks_embedded,
          chunks_errored:  consumerStats.chunks_errored,
          batches:         consumerStats.batches_processed,
          backend_used:    consumerStats.backend_used,
          paused:          consumerStats.paused,
          interrupted:     consumerStats.interrupted,
        });

        this.activeConsumers.delete(runId);

        // ── IVF-PQ rebuild (after writes, never during) ────────────────
        if (!consumerStats.paused && !consumerStats.interrupted) {
          try {
            // Reuse the run's own dimension — re-resolving a backend here would
            // reintroduce the very substitution the preflight exists to prevent.
            let vectorDim = preflight?.vectorDim;
            if (vectorDim === undefined) {
              const backend = await createEmbeddingBackend({ backend: preflight?.name });
              assertLease();
              vectorDim = await probeVectorDim(backend);
              assertLease();
            }
            assertLease();
            const table = await openChunksTable(projectPath, vectorDim, assertLease);
            assertLease();
            const rebuilder = new IvfRebuild(db, projectPath);
            const rebuildResult = await rebuilder.maybeRebuild(table, vectorDim, assertLease);
            assertLease();
            if (rebuildResult.triggered) {
              log.info('ivf-pq rebuild complete', {
                phase:           'ivf_rebuild',
                duration_ms:     rebuildResult.duration_ms,
                vector_count:    rebuildResult.vector_count,
                num_partitions:  rebuildResult.num_partitions,
                num_sub_vectors: rebuildResult.num_sub_vectors,
              });
            } else {
              log.debug('ivf-pq rebuild skipped', { phase: 'ivf_rebuild', reason: rebuildResult.reason });
            }
          } catch (ivfErr) {
            if (ivfErr instanceof LeaseLostError) throw ivfErr;
            log.warn('ivf-pq rebuild failed (non-fatal)', {
              phase: 'ivf_rebuild',
              msg:   ivfErr instanceof Error ? ivfErr.message : String(ivfErr),
            });
          }
        }

        assertLease();
        runsRepo.update(runId, {
          status: consumerStats.final_status,
          pause_requested: 0,
          ...(consumerStats.remaining_errors > 0 ? { error: `${consumerStats.remaining_errors} chunks remain in error state.` } : {}),
          updated_at: Date.now(),
        });
        this.resolvePauseWaiter(runId);
      }

      // Phase 1-only run completes here
      if (!phases.includes('embedding')) {
        assertLease();
        runsRepo.update(runId, { status: 'completed', updated_at: Date.now() });
      }
    } finally {
      db.close();
      this.resolvePauseWaiter(runId);
      this.activeConsumers.delete(runId);
    }
  }
}
