import { getConfig, type IndexerConfig } from '../../config.js';
import { IndexerError, ErrorCode } from '../../errors/codes.js';
import { OpenRouterBackend } from './backends/OpenRouterBackend.js';
import type { BackendCapabilities, EmbeddingBackend } from './EmbeddingBackend.js';
import { rootLogger } from '@agent-forge/local-memory-shared';
import {
  DEFAULT_BACKEND,
  DEFAULT_OPENROUTER_EMBED_MODEL,
  DEFAULT_BATCH_SIZE_OPENROUTER,
  NOMINAL_VECTOR_DIMS,
} from '../../constants.js';

export type BackendOption = 'openrouter';
export type ResolvedBackend = 'openrouter';

export interface BackendFactoryOptions {
  backend?: BackendOption;
  batchSize?: number;
}

const log = rootLogger.child({ component: 'EmbeddingBackendFactory' });

function logSelectedBackend(caps: BackendCapabilities, latencyMs: number): void {
  log.info('embedding backend selected', {
    backend: caps.name,
    model: caps.model,
    gpuAccelerated: caps.gpuAccelerated,
    dimensions: caps.dimensions,
    maxBatchSize: caps.maxBatchSize,
    estimatedThroughput: caps.estimatedThroughput,
    latencyMs,
  });
}

/**
 * Returns the recommended batch size for a given backend type.
 */
export function getOptimalBatchSize(_backendName?: string): number {
  return DEFAULT_BATCH_SIZE_OPENROUTER;
}

/**
 * Resolves the embedding model for OpenRouter.
 */
export function resolveEmbedModelFor(
  cfg: IndexerConfig = getConfig(),
): string {
  const configured = cfg.embedModel?.trim();
  const looksGeminiOrOllama =
    !!configured && (configured.startsWith('gemini') || configured.startsWith('models/') || configured.endsWith(':4b'));
  return configured && !looksGeminiOrOllama ? configured : DEFAULT_OPENROUTER_EMBED_MODEL;
}

/**
 * Nominal vector dimension for a model, without any network call.
 * Advisory only - used to describe a backend in confirmation and mismatch
 * messages. The authoritative dimension comes from probeVectorDim().
 */
export function nominalVectorDim(
  model: string,
  cfg: IndexerConfig = getConfig(),
): number | undefined {
  if (cfg.embedDimension) return cfg.embedDimension;
  const bare = model.startsWith('models/') ? model.slice(7) : model;
  return NOMINAL_VECTOR_DIMS[bare];
}

/** Human-readable one-liner for a backend/model pair, used in agent-facing messages. */
export function describeBackend(model: string): string {
  const dim = nominalVectorDim(model);
  return dim ? `openrouter / ${model} / dim ${dim}` : `openrouter / ${model}`;
}

function unavailable(model: string, hint: string): IndexerError {
  return new IndexerError(
    ErrorCode.EMBEDDING_BACKEND_UNAVAILABLE,
    `Embedding backend "openrouter" (model "${model}") is unavailable. ${hint} ` +
    'Indexing was NOT started and no other backend was substituted - starting a different backend ' +
    'would write vectors into an incompatible vector space.',
    { backend: 'openrouter', model, fallback_attempted: false },
  );
}

function instantiate(
  model: string,
  cfg: IndexerConfig,
  batchSize?: number,
): EmbeddingBackend {
  return new OpenRouterBackend(
    model,
    cfg.openrouterApiKey,
    batchSize ?? DEFAULT_BATCH_SIZE_OPENROUTER,
    cfg.openrouterBaseUrl,
  );
}

function unavailableHint(cfg: IndexerConfig): string {
  return cfg.openrouterApiKey
    ? 'The API key was found but the OpenRouter embedding call failed - check quota, network access, and model validity.'
    : 'No OpenRouter API key found: store it in the keyring (see local-memory-indexer README) or set OPENROUTER_API_KEY.';
}

/**
 * Creates the requested embedding backend, verifying health first.
 *
 * Fails closed: if the requested backend is unhealthy this throws. It never
 * substitutes another backend, because the caller's index is tied to one
 * vector space and a substitution would corrupt it silently.
 */
export async function createEmbeddingBackend(
  opts: BackendFactoryOptions = {},
): Promise<EmbeddingBackend> {
  const cfg = getConfig();
  const model = resolveEmbedModelFor(cfg);
  const backend = instantiate(model, cfg, opts.batchSize);

  const health = await backend.healthCheck();
  if (!health.healthy) {
    throw unavailable(model, unavailableHint(cfg));
  }

  const caps = await backend.getCapabilities();
  logSelectedBackend(caps, health.latencyMs);
  return backend;
}

/**
 * Probe backend capabilities without selecting it for a run.
 * Used by get_indexing_status to report GPU/throughput for the active backend.
 */
export async function probeBackendCapabilities(
  _backendName?: string,
): Promise<BackendCapabilities | null> {
  try {
    const backend = await createEmbeddingBackend();
    return backend.getCapabilities();
  } catch {
    return null;
  }
}

/**
 * Embeds a single probe text and returns the vector dimension.
 */
export async function probeVectorDim(backend: EmbeddingBackend): Promise<number> {
  const vectors = await backend.embed(['probe'], { timeoutMs: 30_000 });
  const dim = vectors[0]?.length;
  if (!dim) throw new Error('Embedding backend returned empty vector on probe');
  return dim;
}
