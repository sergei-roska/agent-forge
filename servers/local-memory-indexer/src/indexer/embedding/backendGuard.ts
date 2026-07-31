import type Database from 'better-sqlite3';
import { IndexMetaRepo, type IndexMeta } from '../../storage/repositories/IndexMetaRepo.js';
import { readExistingChunksTable } from '../../storage/lancedb.js';
import { IndexerError, ErrorCode } from '../../errors/codes.js';
import { DEFAULT_BACKEND } from '../../constants.js';
import {
  describeBackend,
  nominalVectorDim,
  resolveEmbedModelFor,
  type ResolvedBackend,
} from './EmbeddingBackendFactory.js';

/** What the index currently is, as far as we can determine. */
export interface ExistingIndexFacts {
  /** Recorded provenance, when the index was written by a version that tracks it. */
  meta: IndexMeta | undefined;
  /** Vector dimension baked into the LanceDB table, if a table exists. */
  vectorDim: number | undefined;
  vectorCount: number;
  /** True when vectors exist but nothing recorded which backend produced them. */
  legacyUnknownProvenance: boolean;
}

export interface BackendDescriptor {
  backend: ResolvedBackend;
  model: string;
  vector_dim?: number;
}

export type BackendGateOutcome =
  | { kind: 'ok'; requested: BackendDescriptor; existing: ExistingIndexFacts }
  | {
      kind: 'needs_confirmation';
      requested: BackendDescriptor;
      existing: ExistingIndexFacts;
      message: string;
      details: Record<string, unknown>;
    };

function descriptorFor(backend: ResolvedBackend): BackendDescriptor {
  const model = resolveEmbedModelFor(backend);
  const dim   = nominalVectorDim(backend, model);
  return dim === undefined ? { backend, model } : { backend, model, vector_dim: dim };
}

function describeExisting(facts: ExistingIndexFacts): string {
  if (facts.meta) {
    return `${facts.meta.embed_backend} / ${facts.meta.embed_model} / dim ${facts.meta.vector_dim} / ${facts.vectorCount} vectors`;
  }
  if (facts.legacyUnknownProvenance) {
    return `unknown backend (index predates provenance tracking) / dim ${facts.vectorDim ?? 'unknown'} / ${facts.vectorCount} vectors`;
  }
  return 'none';
}

export async function readExistingIndexFacts(
  db: Database.Database,
  projectPath: string,
): Promise<ExistingIndexFacts> {
  const meta  = new IndexMetaRepo(db).get(projectPath);
  const table = await readExistingChunksTable(projectPath);

  return {
    meta,
    vectorDim:   meta?.vector_dim ?? table.vectorDim,
    vectorCount: table.rowCount,
    legacyUnknownProvenance: !meta && table.rowCount > 0,
  };
}

function mismatch(
  requested: BackendDescriptor,
  facts: ExistingIndexFacts,
  reason: string,
): IndexerError {
  return new IndexerError(
    ErrorCode.BACKEND_INDEX_MISMATCH,
    `${reason} Existing index: ${describeExisting(facts)}. Requested: ${describeBackend(requested.backend, requested.model)}. ` +
      'Vector spaces from different embedding models are not comparable, so they cannot be mixed in one index — ' +
      'this is not overridable by confirmation. To switch backends, run delete_project_index for this project, ' +
      `then start_indexing with backend="${requested.backend}".`,
    {
      existing_backend:     facts.meta?.embed_backend ?? (facts.legacyUnknownProvenance ? 'unknown' : null),
      existing_model:       facts.meta?.embed_model ?? null,
      existing_vector_dim:  facts.vectorDim ?? null,
      existing_vector_count: facts.vectorCount,
      requested_backend:    requested.backend,
      requested_model:      requested.model,
      requested_vector_dim: requested.vector_dim ?? null,
      recovery:             'delete_project_index',
    },
  );
}

/**
 * Gates an embedding run against the index's existing provenance.
 *
 * Three outcomes, and no fourth:
 *  - `ok` — the run may proceed.
 *  - `needs_confirmation` — a non-default backend was named; the caller must
 *    re-invoke with confirm_backend=true after checking with the user.
 *  - throws BACKEND_INDEX_MISMATCH — the requested backend disagrees with what
 *    the index already holds. Confirmation does not unlock this; the index must
 *    be deleted first.
 *
 * Gemini is the only backend that proceeds implicitly, and only onto an index
 * that is already Gemini (or empty). Every other backend must be named
 * explicitly *and* confirmed, so a local-model run is never something the
 * indexer decided on its own.
 */
export async function gateBackendAgainstIndex(
  db: Database.Database,
  projectPath: string,
  resolved: ResolvedBackend,
  confirmed: boolean,
): Promise<BackendGateOutcome> {
  const requested = descriptorFor(resolved);
  const facts     = await readExistingIndexFacts(db, projectPath);

  const existingBackend = facts.meta?.embed_backend;

  const isGeminiCompatible =
    (existingBackend === 'gemini' && resolved === 'openrouter') ||
    (existingBackend === 'openrouter' && resolved === 'gemini');

  if (existingBackend && existingBackend !== resolved && !isGeminiCompatible) {
    throw mismatch(requested, facts, `Index for this project was built with "${existingBackend}", not "${resolved}".`);
  }

  // Index written before provenance tracking: the table's fixed vector dimension
  // is the only evidence available. Accept it only when the dimensions agree.
  if (facts.legacyUnknownProvenance) {
    const expected = requested.vector_dim;
    if (expected !== undefined && facts.vectorDim !== undefined && expected !== facts.vectorDim) {
      throw mismatch(
        requested,
        facts,
        `Existing index has ${facts.vectorDim}-dimensional vectors, incompatible with "${resolved}" (${expected}).`,
      );
    }
  }

  if (resolved === DEFAULT_BACKEND) return { kind: 'ok', requested, existing: facts };

  if (confirmed) return { kind: 'ok', requested, existing: facts };

  const existingSummary = describeExisting(facts);
  const message =
    facts.vectorCount > 0
      ? `Backend "${resolved}" was requested for an index already built with it (${existingSummary}). ` +
        `This run will add ${describeBackend(resolved, requested.model)} vectors using a local model rather than the default ${DEFAULT_BACKEND}. ` +
        'Ask the user to confirm, then re-invoke start_indexing with the same arguments plus confirm_backend=true.'
      : `Backend "${resolved}" was requested but this project has no index yet, so there is nothing to match against. ` +
        `A new index will be created as ${describeBackend(resolved, requested.model)} — locking the project to a local model instead of the default ${DEFAULT_BACKEND}. ` +
        'Ask the user to confirm, then re-invoke start_indexing with the same arguments plus confirm_backend=true.';

  return {
    kind: 'needs_confirmation',
    requested,
    existing: facts,
    message,
    details: {
      error_code:            ErrorCode.BACKEND_CONFIRMATION_REQUIRED,
      requested_backend:     resolved,
      requested_model:       requested.model,
      requested_vector_dim:  requested.vector_dim ?? null,
      existing_index:        existingSummary,
      existing_backend:      existingBackend ?? (facts.legacyUnknownProvenance ? 'unknown' : null),
      existing_vector_count: facts.vectorCount,
      default_backend:       DEFAULT_BACKEND,
      confirm_with:          { confirm_backend: true },
    },
  };
}

/**
 * Second, authoritative provenance check — run after preflight, once the real
 * model and vector dimension are known.
 *
 * The pre-start gate can only compare backend names and *nominal* dimensions, so
 * it cannot catch a change within one provider: same backend, different model or
 * a different EMBED_DIMENSION. Left unchecked those reach mergeInsert and fail
 * partway through an incremental run, against an index that is already populated.
 * Here the probed values are compared against what the index actually holds.
 */
export async function assertPreflightMatchesIndex(
  db: Database.Database,
  projectPath: string,
  actual: { backend: ResolvedBackend; model: string; vectorDim: number },
): Promise<void> {
  const facts = await readExistingIndexFacts(db, projectPath);
  const requested: BackendDescriptor = {
    backend: actual.backend,
    model: actual.model,
    vector_dim: actual.vectorDim,
  };

  // Authoritative dimension check: the table's own schema, whether or not
  // provenance was recorded, plus the recorded dimension when it exists.
  const indexDim = facts.meta?.vector_dim ?? (facts.vectorCount > 0 ? facts.vectorDim : undefined);
  if (indexDim !== undefined && indexDim !== actual.vectorDim) {
    throw mismatch(
      requested,
      facts,
      `Index holds ${indexDim}-dimensional vectors but "${actual.backend}" now produces ${actual.vectorDim}.`,
    );
  }

  if (facts.meta && facts.meta.embed_model !== actual.model) {
    throw mismatch(
      requested,
      facts,
      `Index was built with model "${facts.meta.embed_model}" but this run would use "${actual.model}".`,
    );
  }
}

/** Records which backend produced the vectors now in the index. */
export function recordIndexProvenance(
  db: Database.Database,
  projectPath: string,
  backend: ResolvedBackend,
  model: string,
  vectorDim: number,
): void {
  new IndexMetaRepo(db).upsert({
    project_path:  projectPath,
    embed_backend: backend,
    embed_model:   model,
    vector_dim:    vectorDim,
  });
}
