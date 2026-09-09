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

    if (!vector || vector.length === 0) {
      throw new SearchError(
        ErrorCode.EMBEDDING_BACKEND_UNAVAILABLE,
        `Backend "${backend}" (model "${model}") returned an empty query vector.`,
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
      throw new Error('no OpenRouter API key (set OPENROUTER_API_KEY or create ~/.config/agent-forge/openrouter.key)');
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
    const json = (await res.json()) as { data?: { embedding: number[]; index: number }[] };
    const vec = json.data?.[0]?.embedding;
    return Array.isArray(vec) && vec.length > 0 ? vec : null;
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
    const json = (await res.json()) as { embeddings?: number[][] };
    const vec = json.embeddings?.[0];
    return Array.isArray(vec) && vec.length > 0 ? vec : null;
  }

  async probe(): Promise<{ available: boolean; backend?: EmbedderBackend }> {
    try {
      const vec = await this.embedViaOpenRouter('health probe', DEFAULT_OPENROUTER_EMBED_MODEL);
      if (vec) return { available: true, backend: 'openrouter' };
    } catch {
      // Reported as unavailable below.
    }
    return { available: false };
  }
}
