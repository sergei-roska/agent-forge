import { getConfig } from '../config.js';
import { SearchError, ErrorCode } from '../errors/codes.js';
import {
  DEFAULT_BACKEND,
  LEGACY_GEMINI_EMBED_MODEL,
  LEGACY_OLLAMA_EMBED_MODEL,
  DEFAULT_OPENROUTER_EMBED_MODEL,
} from '../constants.js';
import {
  describeRequirement,
  type EmbedRequirement,
  type QueryBackend,
} from './requirement.js';

export type EmbedderBackend = QueryBackend;

export interface EmbedResult {
  vector: number[];
  backend: EmbedderBackend;
  model: string;
}

export interface EmbedProbeResult {
  available: boolean;
  backend?: EmbedderBackend;
  model?: string;
  vector_dim?: number;
  error?: string;
}

export class QueryEmbedder {
  constructor(private readonly cfg = getConfig()) {}

  async embed(query: string, requirement?: EmbedRequirement): Promise<EmbedResult> {
    const backend: QueryBackend = requirement?.backend ?? DEFAULT_BACKEND;
    const model =
      requirement?.model ??
      (backend === 'openrouter'
        ? DEFAULT_OPENROUTER_EMBED_MODEL
        : backend === 'gemini'
          ? LEGACY_GEMINI_EMBED_MODEL
          : LEGACY_OLLAMA_EMBED_MODEL);

    let vector: number[] | null;
    try {
      if (backend === 'openrouter' || backend === 'gemini') {
        // 'gemini' here means old index - use OpenRouter to produce the vector.
        // This only works if the index used google/gemini-embedding-2 via OpenRouter
        // (same model, same vectors). If the model differs, the dimension check below catches it.
        vector = await this.embedViaOpenRouter(query, model);
      } else {
        vector = await this.embedViaOllama(query, model);
      }
    } catch (err) {
      throw new SearchError(
        ErrorCode.EMBEDDING_BACKEND_UNAVAILABLE,
        `Query vectorization failed on "${backend}" (model "${model}"): ` +
          `${err instanceof Error ? err.message : String(err)}. ` +
          'No other backend was tried.',
        { backend, model },
      );
    }

    if (!vector) {
      throw new SearchError(
        ErrorCode.EMBEDDING_BACKEND_UNAVAILABLE,
        `Backend "${backend}" (model "${model}") returned a malformed or empty query vector.`,
        { backend, model },
      );
    }

    if (requirement && vector.length !== requirement.vectorDim) {
      throw new SearchError(
        ErrorCode.EMBEDDING_BACKEND_UNAVAILABLE,
        `Query vector has ${vector.length} dimensions but the index requires ${requirement.vectorDim} ` +
          `(${describeRequirement(requirement)}). Refusing to search an incompatible vector space.`,
        { backend, model, produced_dim: vector.length, required_dim: requirement.vectorDim },
      );
    }

    return { vector, backend, model };
  }

  private async embedViaOpenRouter(query: string, model: string): Promise<number[] | null> {
    const apiKey = this.cfg.openrouterApiKey;
    if (!apiKey) {
      throw new Error('No OpenRouter API key found. Store it in the keyring (see local-memory-search README) or set OPENROUTER_API_KEY.');
    }
    const baseUrl = this.cfg.openrouterBaseUrl.replace(/\/+$/, '');
    const res = await fetch(`${baseUrl}/embeddings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
        'HTTP-Referer': 'https://github.com/agent-forge',
        'X-Title': 'Agent Forge Local Memory Search',
      },
      body: JSON.stringify({ model, input: [query] }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`OpenRouter embed failed HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const json = (await res.json()) as { data?: { embedding?: unknown; index?: number }[] };
    if (!Array.isArray(json.data) || json.data.length !== 1) return null;
    return parseVector(json.data[0]?.embedding);
  }

  private async embedViaOllama(query: string, model: string): Promise<number[] | null> {
    // Kept for backward compat with indexes built on Ollama.
    // If user has no Ollama running, this will fail and surface as EMBEDDING_BACKEND_UNAVAILABLE.
    const ollamaUrl = process.env['OLLAMA_BASE_URL'] ?? 'http://127.0.0.1:11434';
    const res = await fetch(`${ollamaUrl}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: [query] }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Ollama embed failed HTTP ${res.status}`);
    const json = (await res.json()) as { embeddings?: unknown[] };
    if (!Array.isArray(json.embeddings) || json.embeddings.length !== 1) return null;
    return parseVector(json.embeddings[0]);
  }

  async probe(requirement?: EmbedRequirement): Promise<EmbedProbeResult> {
    const backend = requirement?.backend ?? DEFAULT_BACKEND;
    const model = requirement?.model ?? DEFAULT_OPENROUTER_EMBED_MODEL;
    try {
      const result = await this.embed('health probe', requirement);
      return {
        available: true,
        backend: result.backend,
        model: result.model,
        vector_dim: result.vector.length,
      };
    } catch (error) {
      return {
        available: false,
        backend,
        model,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

function parseVector(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  if (!value.every((entry) => typeof entry === 'number' && Number.isFinite(entry))) return null;
  return value as number[];
}
