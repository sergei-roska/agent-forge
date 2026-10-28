import type { ToolDefinition } from '../mcp/runtime.js';
import type { SearchEngine } from '../search/SearchEngine.js';
import { ok, structuredError } from '../mcp/envelope.js';
import { ErrorCode } from '../errors/codes.js';
import {
  healthCheckShape, HealthCheckSchema,
  indexStatusShape, IndexStatusSchema,
  doctorIndexShape, DoctorIndexSchema,
  explainMatchShape, ExplainMatchSchema,
} from '../contracts/schemas.js';
import { validateProject } from './shared.js';
import { buildWherePredicate } from '../storage/filters.js';
import { LanceReader } from '../storage/LanceReader.js';
import { SqliteReader } from '../storage/SqliteReader.js';
import type { IndexStatsSnapshot } from '../storage/SqliteReader.js';
import { doctorIndex, summarizeDoctor } from '../health/doctor.js';
import { describeRequirement, resolveEmbedRequirement } from '../embedding/requirement.js';
import { CONTRACT_VERSION, SCHEMA_VERSION, DEFAULT_TOP_K_CANDIDATES } from '../constants.js';

const startedAt = Date.now();

export function makeHealthCheckTool(engine: SearchEngine): ToolDefinition {
  return {
    name: 'health_check',
    description: 'Check search readiness: LanceDB, embeddings, FTS, schema_version. Set verbose=true for capabilities and doctor summary.',
    inputSchema: healthCheckShape,
    handler: async (raw) => {
      const a = HealthCheckSchema.parse(raw);
      const proj = validateProject(a.project_path);
      if ('error' in proj) return proj.error;

      const lanceExists = LanceReader.exists(proj.path);
      const sqliteExists = SqliteReader.exists(proj.path);
      let lanceError: string | undefined;
      let sqliteError: string | undefined;
      let lance: Awaited<ReturnType<SearchEngine['lance']>> = null;
      let sqlite: ReturnType<SearchEngine['sqlite']> = null;
      if (lanceExists) {
        try { lance = await engine.lance(proj.path); }
        catch (error) { lanceError = errorMessage(error); }
        if (!lance && !lanceError) lanceError = 'Reader could not open the existing database.';
      }
      if (sqliteExists) {
        try { sqlite = engine.sqlite(proj.path); }
        catch (error) { sqliteError = errorMessage(error); }
        if (!sqlite && !sqliteError) sqliteError = 'Reader could not open the existing database.';
      }
      const where = buildWherePredicate(proj.path);
      let compatibleVectors = 0;
      let lanceProbeError: string | undefined;
      let lanceFtsError: string | undefined;
      if (lance) {
        try { compatibleVectors = await lance.count(where); }
        catch (error) { lanceProbeError = errorMessage(error); }
        if (!lanceProbeError) {
          try { await lance.ftsSearch('health probe', where, 1); }
          catch (error) { lanceFtsError = errorMessage(error); }
        }
      }
      let stats: IndexStatsSnapshot | undefined;
      let keywordChunks = 0;
      let sqliteProbeError: string | undefined;
      if (sqlite) {
        try {
          stats = sqlite.stats(proj.path);
          keywordChunks = sqlite.countChunksWithText(proj.path);
        } catch (error) { sqliteProbeError = errorMessage(error); }
      }
      const lanceAvailable = lance !== null && !lanceProbeError;
      const sqliteAvailable = sqlite !== null && !sqliteProbeError;
      const { versions, errors: schemaProbeErrors } = await readSchemaVersions(lance, sqlite, proj.path);
      const schemaMismatch = versions.some((version) => version !== SCHEMA_VERSION);
      const embeddingCompatibility = await inspectEmbeddingCompatibility(lance, sqlite, proj.path, compatibleVectors);
      let embed: { available: boolean; backend?: string; model?: string; error?: string } = { available: false };
      if (compatibleVectors > 0 && embeddingCompatibility.requirement) {
        try { embed = await engine.getEmbedder().probe(embeddingCompatibility.requirement); }
        catch (error) { embed = { available: false, error: errorMessage(error) }; }
      }
      const semanticSearch = compatibleVectors > 0 && embed.available && !embeddingCompatibility.issue;
      const keywordSearch = (keywordChunks > 0 && sqliteAvailable) ||
        (compatibleVectors > 0 && lance !== null && !lanceProbeError && !lanceFtsError);
      const retrievalAvailable = semanticSearch || keywordSearch;

      const warnings: string[] = [];
      if (!lanceExists) warnings.push('LanceDB index not found for this project.');
      if (lanceError) warnings.push(`LANCEDB_UNREADABLE: ${lanceError}`);
      if (lanceProbeError) warnings.push(`LANCEDB_PROBE_FAILED: ${lanceProbeError}`);
      if (lanceFtsError) warnings.push(`LANCEDB_FTS_UNAVAILABLE: ${lanceFtsError}`);
      if (sqliteError) warnings.push(`SQLITE_UNREADABLE: ${sqliteError}`);
      if (sqliteProbeError) warnings.push(`SQLITE_PROBE_FAILED: ${sqliteProbeError}`);
      for (const error of schemaProbeErrors) warnings.push(`SCHEMA_PROBE_FAILED: ${error}`);
      if (!embed.available && compatibleVectors > 0) {
        warnings.push(`EMBEDDING_BACKEND_UNAVAILABLE: ${embed.error ?? 'The index-selected embedding backend could not be verified.'}`);
      }
      if (schemaMismatch) warnings.push(`SCHEMA_VERSION_MISMATCH: Stored schema versions [${versions.join(', ')}] do not match ${SCHEMA_VERSION}; affected chunks are excluded from search.`);
      if (embeddingCompatibility.issue) warnings.push(`EMBEDDING_MODEL_INCOMPATIBLE: ${embeddingCompatibility.issue}`);
      else if (embeddingCompatibility.requirement?.source === 'inferred_from_dimension') {
        warnings.push(`EMBEDDING_MODEL_INFERRED: ${describeRequirement(embeddingCompatibility.requirement)}.`);
      }

      const status = retrievalAvailable
        ? (semanticSearch && keywordSearch && !schemaMismatch ? 'ready' : 'degraded')
        : (lanceExists || sqliteExists || lanceError || sqliteError || lanceProbeError || sqliteProbeError || schemaMismatch)
          ? 'degraded'
          : 'uninitialized';

      const data: Record<string, unknown> = {
        status,
        version: CONTRACT_VERSION,
        schema_version: SCHEMA_VERSION,
        index_path: proj.path,
        lancedb_available: lanceAvailable,
        sqlite_available: sqliteAvailable,
        embedding_backend: embed.available ? embed.backend : null,
        uptime_seconds: Math.round((Date.now() - startedAt) / 1000),
      };

      if (a.verbose) {
        const pendingChunks = stats?.pending_chunks ?? 0;
        const indexedChunks = (stats?.embedded_chunks ?? 0) + pendingChunks;

        const capabilities = {
          semantic_search: semanticSearch,
          keyword_search: keywordSearch,
          hybrid_search: semanticSearch && keywordSearch,
          context_pack: keywordSearch,
        };

        data['indexed_chunks'] = compatibleVectors;
        data['schema_versions_present'] = versions;
        data['index_capabilities'] = capabilities;
        data['pending_chunks'] = pendingChunks;

        // Capability-aware warnings for the verbose path.
        if (!capabilities.semantic_search && indexedChunks > 0) {
          warnings.push(
            'SEMANTIC_SEARCH_UNAVAILABLE: No embedded vectors found. ' +
              'keyword_search and context_pack are available. ' +
              'Run start_indexing (Indexer service) to enable semantic_search.',
          );
        }
        if (!capabilities.keyword_search) {
          warnings.push('KEYWORD_SEARCH_UNAVAILABLE: No chunks indexed for this project. Run start_indexing first.');
        }
        if (pendingChunks > 0) {
          warnings.push(
            `EMBEDDING_IN_PROGRESS: ${pendingChunks} chunk(s) pending embedding. ` +
              'Search operates in partial mode; results will improve as embedding continues.',
          );
        }

        const doctor = await doctorIndex({
          projectPath: proj.path,
          lance,
          sqlite,
          lanceExists,
          sqliteExists,
          lanceOpenError: lanceError ?? lanceProbeError ?? lanceFtsError,
          sqliteOpenError: sqliteError ?? sqliteProbeError ?? schemaProbeErrors.find((e) => e.startsWith('SQLite:')),
        });
        data['index_diagnostics'] = summarizeDoctor(doctor);
        if (!doctor.healthy) {
          for (const issue of doctor.issues) {
            warnings.push(`[DOCTOR] ${issue.message}`);
          }
        }
      }

      return ok(`Search service ${status} for '${proj.path}'.`, data, { warnings: warnings.length ? warnings : undefined });
    },
  };
}

export function makeIndexStatusTool(engine: SearchEngine): ToolDefinition {
  return {
    name: 'index_status',
    description: 'Counts, freshness, enabled search modes. Use BEFORE searching to choose hybrid vs keyword and to detect stale index.',
    inputSchema: indexStatusShape,
    handler: async (raw) => {
      const a = IndexStatusSchema.parse(raw);
      const proj = validateProject(a.project_path);
      if ('error' in proj) return proj.error;

      const warnings: string[] = [];
      let sqlite: ReturnType<SearchEngine['sqlite']> = null;
      let lance: Awaited<ReturnType<SearchEngine['lance']>> = null;
      let stats: IndexStatsSnapshot | undefined;
      let compatibleVectors = 0;
      let lanceProbeError: string | undefined;
      let lanceFtsAvailable = false;
      let embedAvailable = false;
      let ftsReadyChunks = 0;
      try { sqlite = engine.sqlite(proj.path); }
      catch (error) { warnings.push(`SQLITE_UNREADABLE: ${errorMessage(error)}`); }
      try { lance = await engine.lance(proj.path); }
      catch (error) { warnings.push(`LANCEDB_UNREADABLE: ${errorMessage(error)}`); }
      if (!sqlite && SqliteReader.exists(proj.path) && !warnings.some((w) => w.startsWith('SQLITE_UNREADABLE:'))) {
        warnings.push('SQLITE_UNREADABLE: Reader could not open the existing database.');
      }
      if (!lance && LanceReader.exists(proj.path) && !warnings.some((w) => w.startsWith('LANCEDB_UNREADABLE:'))) {
        warnings.push('LANCEDB_UNREADABLE: Reader could not open the existing database.');
      }
      if (sqlite) {
        try {
          stats = sqlite.stats(proj.path);
          ftsReadyChunks = sqlite.countChunksWithText(proj.path);
        } catch (error) { warnings.push(`SQLITE_PROBE_FAILED: ${errorMessage(error)}`); }
      }
      if (lance) {
        try { compatibleVectors = await lance.count(buildWherePredicate(proj.path)); }
        catch (error) { lanceProbeError = errorMessage(error); warnings.push(`LANCEDB_PROBE_FAILED: ${lanceProbeError}`); }
        if (compatibleVectors > 0 && !lanceProbeError) {
          try { await lance.ftsSearch('health probe', buildWherePredicate(proj.path), 1); lanceFtsAvailable = true; }
          catch { /* SQLite LIKE remains the keyword fallback. */ }
        }
      }
      const embeddingCompatibility = await inspectEmbeddingCompatibility(lance, sqlite, proj.path, compatibleVectors);
      if (embeddingCompatibility.issue) warnings.push(`EMBEDDING_MODEL_INCOMPATIBLE: ${embeddingCompatibility.issue}`);
      else if (embeddingCompatibility.requirement?.source === 'inferred_from_dimension') {
        warnings.push(`EMBEDDING_MODEL_INFERRED: ${describeRequirement(embeddingCompatibility.requirement)}.`);
      }
      if (compatibleVectors > 0 && embeddingCompatibility.requirement) {
        try {
          const probe = await engine.getEmbedder().probe(embeddingCompatibility.requirement);
          embedAvailable = probe.available;
          if (!probe.available) warnings.push(`EMBEDDING_BACKEND_UNAVAILABLE: ${probe.error ?? 'The index-selected embedding backend could not be verified.'}`);
        } catch (error) {
          warnings.push(`EMBEDDING_BACKEND_UNAVAILABLE: ${errorMessage(error)}`);
        }
      }

      const indexedChunks = (stats?.embedded_chunks ?? 0) + (stats?.pending_chunks ?? 0);
      const pendingChunks = stats?.pending_chunks ?? 0;
      const embeddedChunks = stats?.embedded_chunks ?? 0;
      const staleRatio = stats && stats.vector_count > 0
        ? Math.max(0, (stats.vector_count - compatibleVectors) / stats.vector_count)
        : 0;

      // Probe FTS availability (chunks with text content, regardless of vector status).
      // fts_ready_chunks counts chunks that can serve keyword search right now.

      // Capability flags: what search modes are usable right now.
      const semanticSearch = compatibleVectors > 0 && embedAvailable && !embeddingCompatibility.issue;
      const keywordSearch = ftsReadyChunks > 0 || lanceFtsAvailable;
      const capabilities = {
        /** True when ≥1 vector is embedded and schema-compatible. */
        semantic_search: semanticSearch,
        /** True when ≥1 chunk with text content exists (keyword/FTS or SQLite LIKE). */
        keyword_search: keywordSearch,
        /** True when both legs are available. */
        hybrid_search: semanticSearch && keywordSearch,
        /** True when keyword_search is available (context pack builds from any search leg). */
        context_pack: keywordSearch || semanticSearch,
      };

      // Actionable hints when the index is partially embedded.
      if (pendingChunks > 0 && embeddedChunks === 0) {
        warnings.push(
          `EMBEDDING_NOT_STARTED: ${pendingChunks} chunk(s) pending embedding. ` +
            'keyword_search and context_pack are available now; semantic_search and hybrid_search require embedding to complete. ' +
            'Run start_indexing (Indexer service) to begin embedding.',
        );
      } else if (pendingChunks > 0) {
        warnings.push(
          `EMBEDDING_IN_PROGRESS: ${pendingChunks} chunk(s) still pending. ` +
            `hybrid_search has ${compatibleVectors} vectors available now; all modes will improve as embedding continues.`,
        );
      }

      const data = {
        project_path: proj.path,
        indexed_files: stats?.indexed_files ?? 0,
        indexed_chunks: indexedChunks,
        embedded_chunks: embeddedChunks,
        pending_chunks: pendingChunks,
        compatible_vectors: compatibleVectors,
        declared_vector_count: stats?.vector_count ?? 0,
        fts_ready_chunks: ftsReadyChunks,
        last_indexed_at: stats?.last_indexed_at ?? null,
        stale_ratio: round(staleRatio),
        schema_version: SCHEMA_VERSION,
        capabilities,
      };

      const summary =
        `Project '${proj.path}': ${data.indexed_files} files, ${compatibleVectors} compatible vectors` +
        `${pendingChunks ? `, ${pendingChunks} pending embedding` : ''}. ` +
        `Modes available: ${Object.entries(capabilities)
          .filter(([, v]) => v)
          .map(([k]) => k)
          .join(', ') || 'none (no chunks indexed)'}.`;

      return ok(summary, data, { warnings: warnings.length ? warnings : undefined });
    },
  };
}

export function makeDoctorIndexTool(engine: SearchEngine): ToolDefinition {
  return {
    name: 'doctor_index',
    description:
      'READ-ONLY index diagnostics. auto_fix is a no-op here. Use to diagnose. Do NOT expect repairs here — use local-memory-indexer:doctor_index(auto_fix=true).',
    inputSchema: doctorIndexShape,
    handler: async (raw) => {
      const a = DoctorIndexSchema.parse(raw);
      const proj = validateProject(a.project_path);
      if ('error' in proj) return proj.error;

      const lanceExists = LanceReader.exists(proj.path);
      const sqliteExists = SqliteReader.exists(proj.path);
      let lanceError: string | undefined;
      let sqliteError: string | undefined;
      let lance: Awaited<ReturnType<SearchEngine['lance']>> = null;
      let sqlite: ReturnType<SearchEngine['sqlite']> = null;
      try { lance = await engine.lance(proj.path); }
      catch (error) { lanceError = errorMessage(error); }
      try { sqlite = engine.sqlite(proj.path); }
      catch (error) { sqliteError = errorMessage(error); }
      if (lanceExists && !lance && !lanceError) lanceError = 'Reader could not open the existing database.';
      if (sqliteExists && !sqlite && !sqliteError) sqliteError = 'Reader could not open the existing database.';
      const result = await doctorIndex({
        projectPath: proj.path, lance, sqlite, lanceExists, sqliteExists,
        lanceOpenError: lanceError, sqliteOpenError: sqliteError,
      });

      const note = a.auto_fix
        ? 'auto_fix is read-only here. Run doctor_index with auto_fix=true on the Indexer service to apply repairs.'
        : undefined;

      return ok(
        result.healthy
          ? `Index healthy for '${proj.path}' (${result.checks.length} checks passed).`
          : `${result.issues.length} issue(s) found for '${proj.path}'.`,
        { ...result, note },
      );
    },
  };
}

export function makeExplainMatchTool(engine: SearchEngine): ToolDefinition {
  return {
    name: 'explain_match',
    description: 'Explain ranking for one search hit. Pass same query + result_id (chunk_id) from search_hybrid.',
    inputSchema: explainMatchShape,
    handler: async (raw) => {
      const parsed = ExplainMatchSchema.safeParse(raw);
      if (!parsed.success) return structuredError(ErrorCode.CHUNK_NOT_FOUND, parsed.error.issues[0]?.message ?? 'Invalid input.');
      const a = parsed.data;
      const proj = validateProject(a.project_path);
      if ('error' in proj) return proj.error;

      // Re-run retrieval WITHOUT gap filtering so the target is reachable.
      const outcome = await engine.retrieve({
        query: a.query, projectPath: proj.path,
        alpha: a.alpha, rrfK: 60, recencyWeight: 0.1, gapThreshold: 0,
        topK: DEFAULT_TOP_K_CANDIDATES, legs: 'hybrid', cacheBust: true,
      });

      const idx = outcome.results.findIndex((r) => r.row.chunk_id === a.result_id);
      if (idx < 0) {
        return structuredError(
          ErrorCode.CHUNK_NOT_FOUND,
          `result_id '${a.result_id}' was not among the candidates for this query.`,
          { suggestion: 'Run the same query via search_hybrid first, then explain a returned chunk_id.' },
        );
      }
      const r = outcome.results[idx]!;

      const breakdown = {
        final_score: round(r.score),
        rank: idx + 1,
        score_breakdown: {
          rrf_vector_component: round(r.score_vector),
          rrf_fts_component: round(r.score_fts),
          rank_vector: r.rank_vector,
          rank_fts: r.rank_fts,
          identifier_boost: round(r.identifier_boost),
          recency_multiplier: round(r.recency_multiplier),
        },
        mode: outcome.stats.mode,
        alpha: outcome.stats.alpha,
      };

      const detail = a.verbosity === 'full'
        ? { ...breakdown, file_path: r.row.file_path, start_line: r.row.start_line, end_line: r.row.end_line, text: r.row.text ?? r.row.raw_text ?? '' }
        : breakdown;

      return ok(
        `Chunk ${a.result_id} ranked #${idx + 1} (score ${round(r.score)}) via ${outcome.stats.mode}.`,
        detail,
        { warnings: outcome.stats.warnings.length ? outcome.stats.warnings : undefined },
      );
    },
  };
}

function round(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readSchemaVersions(
  lance: Awaited<ReturnType<SearchEngine['lance']>>,
  sqlite: ReturnType<SearchEngine['sqlite']>,
  projectPath: string,
): Promise<{ versions: string[]; errors: string[] }> {
  const versions = new Set<string>();
  const errors: string[] = [];
  if (lance) {
    try { for (const version of await lance.distinctSchemaVersions(projectPath)) versions.add(version); }
    catch (error) { errors.push(`LanceDB: ${errorMessage(error)}`); }
  }
  if (sqlite) {
    try { for (const version of sqlite.distinctSchemaVersions(projectPath)) versions.add(version); }
    catch (error) { errors.push(`SQLite: ${errorMessage(error)}`); }
  }
  return { versions: [...versions], errors };
}

async function inspectEmbeddingCompatibility(
  lance: Awaited<ReturnType<SearchEngine['lance']>>,
  sqlite: ReturnType<SearchEngine['sqlite']>,
  projectPath: string,
  compatibleVectors: number,
): Promise<{ requirement?: ReturnType<typeof resolveEmbedRequirement>; issue?: string }> {
  if (compatibleVectors === 0) return {};
  if (!lance) return { issue: 'LanceDB is unavailable for vector dimension checks' };

  const vectorDim = await lance.vectorDim();
  const provenance = sqlite?.indexProvenance(projectPath) ?? null;
  if (vectorDim === undefined) {
    return { issue: 'Stored vector dimension could not be read' };
  }
  if (provenance && provenance.vector_dim !== vectorDim) {
    return {
      issue: `Index provenance declares ${provenance.vector_dim} dimensions but LanceDB stores ${vectorDim}`,
    };
  }

  const requirement = resolveEmbedRequirement(provenance, vectorDim);
  if (!requirement) {
    return { issue: `No supported embedding model is known for vector dimension ${vectorDim}` };
  }
  return { requirement };
}
