import { getConfig } from '../config.js';
import { SearchError, ErrorCode } from '../errors/codes.js';

/**
 * Query-time embedding (Spec 08.2 §2.3 step 2a). The query MUST be encoded with
 * the same backend the indexer used, otherwise vectors are not comparable.
 *
 * Selection: Ollama (config.embedModel) first, then Transformers.js. If neither
 * is reachable, {@link QueryEmbedder.embed} throws EMBEDDING_BACKEND_UNAVAILABLE
 * and the pipeline forces keyword-only mode (Spec 08.2 §5.5).
 */
export type EmbedderBackend = 'ollama' | 'transformers_js' | 'gemini';

export interface EmbedResult {
  vector: number[];
  backend: EmbedderBackend;
}

type TransformersPipeline = (
  text: string,
  opts: Record<string, unknown>,
) => Promise<{ data: Float32Array }>;

export class QueryEmbedder {
  private transformersPipeline: TransformersPipeline | null = null;

  constructor(
    private readonly ollamaBaseUrl = getConfig().ollamaBaseUrl,
    private readonly embedModel = getConfig().embedModel,
  ) {}

  /** Encode one query string. Throws EMBEDDING_BACKEND_UNAVAILABLE if no backend works. */
  async embed(query: string): Promise<EmbedResult> {
    const cfg = getConfig();
    const isGeminiPreferred =
      cfg.embedBackend === 'gemini' ||
      cfg.embedModel.startsWith('gemini') ||
      cfg.embedModel.startsWith('text-embedding') ||
      (Boolean(cfg.geminiApiKey) && cfg.embedBackend !== 'ollama' && cfg.embedBackend !== 'transformers_js');

    if (isGeminiPreferred) {
      try {
        const vector = await this.embedViaGemini(query);
        if (vector) return { vector, backend: 'gemini' };
      } catch (err) {
        throw new SearchError(
          ErrorCode.EMBEDDING_BACKEND_UNAVAILABLE,
          `Gemini query vectorization failed: ${err instanceof Error ? err.message : String(err)}`,
          { model: this.embedModel },
        );
      }
    }

    try {
      const vector = await this.embedViaOllama(query);
      if (vector) return { vector, backend: 'ollama' };
    } catch {
      /* fall through to transformers */
    }

    try {
      const vector = await this.embedViaTransformers(query);
      if (vector) return { vector, backend: 'transformers_js' };
    } catch {
      /* fall through to throw */
    }

    throw new SearchError(
      ErrorCode.EMBEDDING_BACKEND_UNAVAILABLE,
      'Query vectorization failed: neither Gemini, Ollama nor Transformers.js is available.',
      { ollama_url: this.ollamaBaseUrl, model: this.embedModel },
    );
  }

  private async embedViaGemini(query: string): Promise<number[] | null> {
    const cfg = getConfig();
    const apiKey = cfg.geminiApiKey;
    if (!apiKey) return null;

    let model =
      cfg.embedModel.startsWith('gemini') || cfg.embedModel.startsWith('text-embedding')
        ? cfg.embedModel
        : 'gemini-embedding-2';
    if (model === 'gemini-embedding-2.0' || model === 'models/gemini-embedding-2.0') {
      model = 'gemini-embedding-2';
    }
    const normalizedModel = model.startsWith('models/') ? model.slice(7) : model;

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${normalizedModel}:embedContent`;
    const payload: Record<string, unknown> = {
      model: `models/${normalizedModel}`,
      content: { parts: [{ text: query }] },
      taskType: 'RETRIEVAL_QUERY',
    };
    if (cfg.embedDimension) {
      payload['outputDimensionality'] = cfg.embedDimension;
    }

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30000),
    });

    if (!res.ok) throw new Error(`Gemini query embed failed HTTP ${res.status}: ${await res.text()}`);
    const json = (await res.json()) as { embedding?: { values?: number[] } };
    const vec = json.embedding?.values;
    return Array.isArray(vec) && vec.length > 0 ? vec : null;
  }

  private async embedViaOllama(query: string): Promise<number[] | null> {
    const res = await fetch(`${this.ollamaBaseUrl}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: this.embedModel, input: [query] }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`Ollama embed failed: ${res.status}`);
    const json = (await res.json()) as { embeddings?: number[][] };
    const vec = json.embeddings?.[0];
    return Array.isArray(vec) && vec.length > 0 ? vec : null;
  }

  private async embedViaTransformers(query: string): Promise<number[] | null> {
    if (!this.transformersPipeline) {
      const modelName = process.env['TRANSFORMERS_MODEL'] ?? 'Xenova/multilingual-e5-large';
      const { pipeline } = await import('@huggingface/transformers');
      this.transformersPipeline = (await pipeline('feature-extraction', modelName, {
        dtype: 'q8',
      })) as unknown as TransformersPipeline;
    }
    const out = await this.transformersPipeline(query, { pooling: 'mean', normalize: true });
    return Array.from(out.data);
  }

  /** Health probe used by health_check (does not throw). */
  async probe(): Promise<{ available: boolean; backend?: EmbedderBackend }> {
    const cfg = getConfig();
    if (cfg.geminiApiKey) {
      try {
        const testVec = await this.embedViaGemini('health probe');
        if (testVec) return { available: true, backend: 'gemini' };
      } catch {
        // fall through
      }
    }

    try {
      const res = await fetch(`${this.ollamaBaseUrl}/api/version`, {
        method: 'GET',
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) return { available: true, backend: 'ollama' };
    } catch {
      // fall through to transformers
    }
    // transformers is always available locally
    return { available: true, backend: 'transformers_js' };
  }
}
