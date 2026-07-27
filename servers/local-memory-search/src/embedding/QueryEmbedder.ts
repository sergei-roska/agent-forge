import { getConfig } from '../config.js';
import { SearchError, ErrorCode } from '../errors/codes.js';
import { DEFAULT_BACKEND, DEFAULT_GEMINI_EMBED_MODEL, DEFAULT_OLLAMA_EMBED_MODEL } from '../constants.js';
import {
  describeRequirement,
  type EmbedRequirement,
  type QueryBackend,
} from './requirement.js';

/**
 * Query-time embedding (Spec 08.2 §2.3 step 2a).
 *
 * The query is encoded with exactly the backend and model the index was built
 * with — passed in as an {@link EmbedRequirement} derived from the index itself.
 * There is deliberately no fallback between backends: encoding a query with a
 * different model than the index produces vectors that are not comparable, which
 * either errors on dimension or silently returns meaningless results. If the
 * required backend is unreachable, this throws EMBEDDING_BACKEND_UNAVAILABLE and
 * the pipeline degrades to keyword-only with a visible warning (Spec 08.2 §5.5).
 */
export type EmbedderBackend = QueryBackend;

export interface EmbedResult {
  vector: number[];
  backend: EmbedderBackend;
  model: string;
}

export class QueryEmbedder {
  constructor(private readonly ollamaBaseUrl = getConfig().ollamaBaseUrl) {}

  /**
   * Encode one query for a specific index.
   *
   * @param requirement What the index demands. Omitted only by callers with no
   *   index in hand (health probes), which then use the default backend.
   */
  async embed(query: string, requirement?: EmbedRequirement): Promise<EmbedResult> {
    const backend: QueryBackend = requirement?.backend ?? DEFAULT_BACKEND;
    const model =
      requirement?.model ??
      (backend === 'gemini' ? DEFAULT_GEMINI_EMBED_MODEL : DEFAULT_OLLAMA_EMBED_MODEL);

    let vector: number[] | null;
    try {
      vector =
        backend === 'gemini'
          ? await this.embedViaGemini(query, model, requirement?.vectorDim)
          : await this.embedViaOllama(query, model);
    } catch (err) {
      throw new SearchError(
        ErrorCode.EMBEDDING_BACKEND_UNAVAILABLE,
        `Query vectorization failed on "${backend}" (model "${model}"): ` +
          `${err instanceof Error ? err.message : String(err)}. ` +
          'No other backend was tried — the query must be encoded by whatever built the index.',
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

    // The index's dimension is the contract. A mismatch means the query was
    // encoded by something other than what produced the index.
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

  private async embedViaGemini(
    query: string,
    model: string,
    vectorDim?: number,
  ): Promise<number[] | null> {
    const cfg = getConfig();
    const apiKey = cfg.geminiApiKey;
    if (!apiKey) {
      throw new Error('no Gemini API key (set GEMINI_API_KEY or create ~/.google_api_key)');
    }

    const normalizedModel = model.startsWith('models/') ? model.slice(7) : model;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${normalizedModel}:embedContent`;

    const payload: Record<string, unknown> = {
      model: `models/${normalizedModel}`,
      content: { parts: [{ text: query }] },
      taskType: 'RETRIEVAL_QUERY',
    };
    // Ask for the index's dimension explicitly so the vectors line up.
    const outputDim = vectorDim ?? cfg.embedDimension;
    if (outputDim) payload['outputDimensionality'] = outputDim;

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    });

    if (!res.ok) {
      throw new Error(`Gemini query embed failed HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }
    const json = (await res.json()) as { embedding?: { values?: number[] } };
    const vec = json.embedding?.values;
    return Array.isArray(vec) && vec.length > 0 ? vec : null;
  }

  private async embedViaOllama(query: string, model: string): Promise<number[] | null> {
    const res = await fetch(`${this.ollamaBaseUrl}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: [query] }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Ollama embed failed HTTP ${res.status} at ${this.ollamaBaseUrl}`);
    const json = (await res.json()) as { embeddings?: number[][] };
    const vec = json.embeddings?.[0];
    return Array.isArray(vec) && vec.length > 0 ? vec : null;
  }

  /**
   * Health probe for health_check. Not index-specific, so it reports whether the
   * default backend can encode at all — it never implies a fallback is available.
   */
  async probe(): Promise<{ available: boolean; backend?: EmbedderBackend }> {
    try {
      const vec = await this.embedViaGemini('health probe', DEFAULT_GEMINI_EMBED_MODEL);
      if (vec) return { available: true, backend: 'gemini' };
    } catch {
      // Reported as unavailable below; no substitution.
    }
    return { available: false };
  }
}
