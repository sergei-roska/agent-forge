import { getConfig, type IndexerConfig } from '../../config.js';
import { IndexerError, ErrorCode } from '../../errors/codes.js';
import { GeminiBackend } from './backends/GeminiBackend.js';
import { OllamaBackend } from './backends/OllamaBackend.js';
import { OpenRouterBackend } from './backends/OpenRouterBackend.js';
import type { BackendCapabilities, EmbeddingBackend } from './EmbeddingBackend.js';
import { rootLogger } from '../../observability/logger.js';
import {
  DEFAULT_BACKEND,
  DEFAULT_GEMINI_EMBED_MODEL,
  DEFAULT_OLLAMA_EMBED_MODEL,
  DEFAULT_OPENROUTER_EMBED_MODEL,
  NOMINAL_VECTOR_DIMS,
} from '../../constants.js';

/** `'auto'` is a deprecated alias for the default backend — it never means "try several". */
export type BackendOption = 'ollama' | 'gemini' | 'openrouter' | 'auto';
export type ResolvedBackend = 'ollama' | 'gemini' | 'openrouter';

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
export function getOptimalBatchSize(backendName: ResolvedBackend): number {
  switch (backendName) {
    case 'ollama': return 50;
    case 'gemini': return 15;
    case 'openrouter': return 20;
  }
}

/**
 * Resolves which backend to use. One rule, no fallback and no environment
 * override: an explicit request wins, otherwise the default (Gemini).
 *
 * The backend lives only in the call argument on purpose — an env var that could
 * redirect the default would be a second, invisible source of truth. `'auto'` is
 * treated as "unspecified", never as "try several": a backend that cannot serve
 * the run must surface as an error, because switching changes the vector space.
 */
export function resolveBackendChoice(requested?: BackendOption): ResolvedBackend {
  return requested && requested !== 'auto' ? requested : DEFAULT_BACKEND;
}

/**
 * Resolves the embedding model for a backend. EMBED_MODEL is honoured only when
 * it actually names a model of that backend — otherwise the backend's own
 * default applies, so the recorded model never lies about what produced the
 * vectors (e.g. EMBED_MODEL=qwen3-embedding:4b must not be reported as the
 * model of a Gemini index).
 */
export function resolveEmbedModelFor(
  backend: ResolvedBackend,
  cfg: IndexerConfig = getConfig(),
): string {
  const configured = cfg.embedModel?.trim();

  switch (backend) {
    case 'gemini': {
      const isGeminiModel =
        !!configured && (configured.startsWith('gemini') || configured.startsWith('text-embedding') || configured.startsWith('models/'));
      return isGeminiModel ? configured : DEFAULT_GEMINI_EMBED_MODEL;
    }
    case 'ollama': {
      const looksForeign =
        !!configured && (configured.startsWith('gemini') || configured.startsWith('text-embedding') || configured.includes('/'));
      return configured && !looksForeign ? configured : DEFAULT_OLLAMA_EMBED_MODEL;
    }
    case 'openrouter': {
      const looksGeminiOrOllama =
        !!configured && (configured.startsWith('gemini') || configured.startsWith('models/') || configured.endsWith(':4b'));
      return configured && !looksGeminiOrOllama ? configured : DEFAULT_OPENROUTER_EMBED_MODEL;
    }
  }
}

/**
 * Nominal vector dimension for a backend/model pair, without any network call.
 * Advisory only — used to describe a backend in confirmation and mismatch
 * messages. The authoritative dimension comes from probeVectorDim().
 */
export function nominalVectorDim(
  backend: ResolvedBackend,
  model: string,
  cfg: IndexerConfig = getConfig(),
): number | undefined {
  if (backend === 'gemini' && cfg.embedDimension) return cfg.embedDimension;
  const bare = model.startsWith('models/') ? model.slice(7) : model;
  return NOMINAL_VECTOR_DIMS[bare];
}

/** Human-readable one-liner for a backend/model pair, used in agent-facing messages. */
export function describeBackend(backend: ResolvedBackend, model: string): string {
  const dim = nominalVectorDim(backend, model);
  return dim ? `${backend} / ${model} / dim ${dim}` : `${backend} / ${model}`;
}

function unavailable(backend: ResolvedBackend, model: string, hint: string): IndexerError {
  return new IndexerError(
    ErrorCode.EMBEDDING_BACKEND_UNAVAILABLE,
    `Embedding backend "${backend}" (model "${model}") is unavailable. ${hint} ` +
      'Indexing was NOT started and no other backend was substituted — starting a different backend ' +
      'would write vectors into an incompatible vector space.',
    { backend, model, fallback_attempted: false },
  );
}

function instantiate(
  backend: ResolvedBackend,
  model: string,
  cfg: IndexerConfig,
  batchSize?: number,
): EmbeddingBackend {
  switch (backend) {
    case 'gemini':
      return new GeminiBackend(model, cfg.geminiApiKey, batchSize, cfg.embedDimension);
    case 'ollama':
      return new OllamaBackend(model, cfg.ollamaBaseUrl, batchSize ?? getOptimalBatchSize('ollama'));
    case 'openrouter':
      return new OpenRouterBackend(model, cfg.openrouterApiKey, batchSize ?? getOptimalBatchSize('openrouter'), cfg.openrouterBaseUrl);
  }
}

function unavailableHint(backend: ResolvedBackend, cfg: IndexerConfig): string {
  switch (backend) {
    case 'gemini':
      return cfg.geminiApiKey
        ? 'The API key was found but the embedding call failed — check quota, network access, and that the model name is valid.'
        : 'No API key found: set GEMINI_API_KEY or create ~/.google_api_key.';
    case 'ollama':
      return `Ensure Ollama is running at ${cfg.ollamaBaseUrl} and the model is pulled (\`ollama pull <model>\`).`;
    case 'openrouter':
      return cfg.openrouterApiKey
        ? 'The API key was found but the OpenRouter embedding call failed — check quota, network access, and model validity.'
        : 'No API key found: set OPENROUTER_API_KEY or create ~/.config/agent-forge/openrouter.key.';
  }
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
  const cfg     = getConfig();
  const choice  = resolveBackendChoice(opts.backend);
  const model   = resolveEmbedModelFor(choice, cfg);
  const backend = instantiate(choice, model, cfg, opts.batchSize);

  const health = await backend.healthCheck();
  if (!health.healthy) {
    throw unavailable(choice, model, unavailableHint(choice, cfg));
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
  backendName: ResolvedBackend,
): Promise<BackendCapabilities | null> {
  try {
    const backend = await createEmbeddingBackend({ backend: backendName });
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
