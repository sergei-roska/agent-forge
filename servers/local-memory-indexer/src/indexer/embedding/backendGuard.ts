import type Database from 'better-sqlite3';
import { IndexMetaRepo, type IndexMeta } from '../../storage/repositories/IndexMetaRepo.js';
import { readExistingChunksTable } from '../../storage/lancedb.js';
import { IndexerError, ErrorCode } from '../../errors/codes.js';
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

export type BackendGateOutcome = {
  kind: 'ok';
  requested: BackendDescriptor;
  existing: ExistingIndexFacts;
};

function descriptorFor(_backend: ResolvedBackend = 'openrouter'): BackendDescriptor {
  const model = resolveEmbedModelFor();
  const dim   = nominalVectorDim(model);
  return dim === undefined ? { backend: 'openrouter', model } : { backend: 'openrouter', model, vector_dim: dim };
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
    vectorDim:   table.vectorDim,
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
    `${reason} Existing index: ${describeExisting(facts)}. Requested: ${describeBackend(requested.model)}. ` +
      'Vector spaces from different embedding models are not comparable, so they cannot be mixed in one index. ' +
      'To switch backends, run delete_project_index for this project, ' +
      'then start_indexing.',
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
 * OpenRouter is now the only and default backend - no confirmation is needed.
 * Throws BACKEND_INDEX_MISMATCH if the index was built with an incompatible backend
 * or dimension.
 */
export async function gateBackendAgainstIndex(
  db: Database.Database,
  projectPath: string,
): Promise<BackendGateOutcome> {
  const requested = descriptorFor('openrouter');
  const facts     = await readExistingIndexFacts(db, projectPath);

  const existingBackend = facts.meta?.embed_backend;

  // Reject if index was built with a different backend (incompatible vector space).
  // 'gemini' and 'openrouter' are compatible if the model was google/gemini-embedding-2.
  const isCompatible =
    !existingBackend ||
    existingBackend === 'openrouter' ||
    existingBackend === 'gemini'; // legacy indexes built with Gemini backend

  if (!isCompatible) {
    throw mismatch(requested, facts, `Index was built with "${existingBackend}", not "openrouter".`);
  }

  // Legacy index: dimension check.
  if (facts.legacyUnknownProvenance) {
    const expected = requested.vector_dim;
    if (expected !== undefined && facts.vectorDim !== undefined && expected !== facts.vectorDim) {
      throw mismatch(
        requested,
        facts,
        `Existing index has ${facts.vectorDim}-dimensional vectors, incompatible with openrouter (${expected}).`,
      );
    }
  }

  return { kind: 'ok', requested, existing: facts };
}

/**
 * Second, authoritative provenance check - run after preflight, once the real
 * model and vector dimension are known.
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
  if (facts.vectorDim !== undefined && facts.vectorDim !== actual.vectorDim) {
    throw mismatch(
      requested,
      facts,
      `Index table schema holds ${facts.vectorDim}-dimensional vectors but "${actual.backend}" now produces ${actual.vectorDim}.`,
    );
  }
  if (facts.meta?.vector_dim !== undefined && facts.meta.vector_dim !== actual.vectorDim) {
    throw mismatch(
      requested,
      facts,
      `Index metadata records ${facts.meta.vector_dim}-dimensional vectors but "${actual.backend}" now produces ${actual.vectorDim}.`,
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
