import {
  BACKEND_BY_VECTOR_DIM,
  DEFAULT_OPENROUTER_EMBED_MODEL,
  LEGACY_GEMINI_EMBED_MODEL,
  LEGACY_OLLAMA_EMBED_MODEL,
} from '../constants.js';
import type { IndexProvenanceRow } from '../storage/SqliteReader.js';

export type QueryBackend = 'gemini' | 'ollama' | 'openrouter';

/**
 * What the query vector must be, dictated by the index rather than by config.
 *
 * A query encoded by a different model than the index is not comparable to it -
 * at best the dimensions differ and the search errors, at worst they coincide and
 * it silently returns nonsense. So this is derived from the index every time.
 */
export interface EmbedRequirement {
  backend: QueryBackend;
  model: string;
  /** Dimension the produced vector must have, verified after embedding. */
  vectorDim: number;
  /** How it was determined - reported so a caller can tell fact from inference. */
  source: 'provenance' | 'inferred_from_dimension';
}

function normalizeBackend(raw: string): QueryBackend | null {
  if (raw === 'openrouter' || raw === 'gemini') return 'openrouter';
  if (raw === 'ollama') return 'ollama';
  return null;
}

function defaultModelFor(backend: QueryBackend): string {
  if (backend === 'openrouter') return DEFAULT_OPENROUTER_EMBED_MODEL;
  if (backend === 'gemini') return LEGACY_GEMINI_EMBED_MODEL;
  return LEGACY_OLLAMA_EMBED_MODEL;
}

/**
 * Determines how to encode a query for a given index.
 *
 * Order of authority:
 *  1. `index_meta` provenance written by the indexer - the fact.
 *  2. The LanceDB vector dimension, which pins the model for indexes written
 *     before provenance existed - an inference, and re-verified after embedding.
 *
 * Returns null when neither is available, meaning the semantic leg must be
 * skipped rather than run with a guessed encoder.
 */
export function resolveEmbedRequirement(
  provenance: IndexProvenanceRow | null,
  indexVectorDim: number | undefined,
): EmbedRequirement | null {
  if (provenance) {
    const backend = normalizeBackend(provenance.embed_backend);
    if (backend) {
      return {
        backend,
        model: provenance.embed_model || defaultModelFor(backend),
        // The table's own dimension wins if the two ever disagree.
        vectorDim: indexVectorDim ?? provenance.vector_dim,
        source: 'provenance',
      };
    }
  }

  if (indexVectorDim !== undefined) {
    const inferred = BACKEND_BY_VECTOR_DIM[indexVectorDim];
    if (inferred) {
      return {
        backend: inferred.backend,
        model: inferred.model,
        vectorDim: indexVectorDim,
        source: 'inferred_from_dimension',
      };
    }
  }

  return null;
}

export function describeRequirement(req: EmbedRequirement): string {
  return `${req.backend} / ${req.model} / dim ${req.vectorDim}`;
}
