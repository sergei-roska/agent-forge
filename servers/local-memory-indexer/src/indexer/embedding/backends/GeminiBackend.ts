import { DEFAULT_BATCH_SIZE_GEMINI } from '../../../constants.js';
import type {
  EmbeddingBackend,
  EmbedOptions,
  HealthCheckResult,
  BackendCapabilities,
} from '../EmbeddingBackend.js';
import { resolveGoogleApiKey } from '../googleApiKey.js';

export class GeminiBackend implements EmbeddingBackend {
  readonly name = 'gemini' as const;
  readonly batchSize: number;
  private readonly apiKey: string | undefined;
  private readonly normalizedModel: string;
  private cachedDimensions: number | null = null;
  readonly model: string;

  constructor(
    model: string = 'gemini-embedding-2',
    apiKey?: string,
    batchSize?: number,
    private readonly outputDimensionality?: number,
  ) {
    this.batchSize = batchSize ?? DEFAULT_BATCH_SIZE_GEMINI;
    this.apiKey = apiKey ?? resolveGoogleApiKey();
    let effectiveModel =
      model.startsWith('gemini') || model.startsWith('text-embedding') ? model : 'gemini-embedding-2';
    if (effectiveModel === 'gemini-embedding-2.0' || effectiveModel === 'models/gemini-embedding-2.0') {
      effectiveModel = 'gemini-embedding-2';
    }
    this.model = effectiveModel;
    this.normalizedModel = effectiveModel.startsWith('models/') ? effectiveModel.slice(7) : effectiveModel;
  }

  private lastRequestTime = 0;

  async embed(texts: string[], opts?: EmbedOptions): Promise<number[][]> {
    if (!this.apiKey) {
      throw new Error('Gemini API Key is missing. Set GEMINI_API_KEY env var or add key to ~/.google_api_key');
    }

    if (texts.length === 0) {
      return [];
    }

    const timeoutMs = opts?.timeoutMs ?? 60_000;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.normalizedModel}:batchEmbedContents`;

    const requests = texts.map((text) => {
      const req: Record<string, unknown> = {
        model: `models/${this.normalizedModel}`,
        content: { parts: [{ text }] },
        taskType: 'RETRIEVAL_DOCUMENT',
      };
      if (this.outputDimensionality) {
        req['outputDimensionality'] = this.outputDimensionality;
      }
      return req;
    });

    const maxRetries = 5;
    let attempt = 0;

    while (attempt < maxRetries) {
      // Pacing delay (ensure at least 1000ms between batch requests to respect RPM / TPM limits)
      const now = Date.now();
      const elapsedSinceLast = now - this.lastRequestTime;
      if (elapsedSinceLast < 1000) {
        await new Promise((r) => setTimeout(r, 1000 - elapsedSinceLast));
      }
      this.lastRequestTime = Date.now();

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.apiKey,
        },
        body: JSON.stringify({ requests }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.status === 429) {
        attempt++;
        if (attempt >= maxRetries) {
          const errText = await res.text();
          throw new Error(`Gemini embed rate limit exceeded (HTTP 429 after ${maxRetries} retries): ${errText.slice(0, 300)}`);
        }
        // Read retry-after header if present, or use exponential backoff: 5s, 10s, 20s, 30s
        const retryAfterHeader = res.headers.get('retry-after');
        const backoffMs = retryAfterHeader ? Number(retryAfterHeader) * 1000 : Math.min(5000 * Math.pow(2, attempt - 1), 30000);
        await new Promise((r) => setTimeout(r, backoffMs));
        continue;
      }

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Gemini embed failed HTTP ${res.status}: ${errText.slice(0, 300)}`);
      }

      const json = (await res.json()) as { embeddings?: { values: number[] }[] };
      if (!Array.isArray(json.embeddings)) {
        throw new Error(`Unexpected Gemini response shape: ${JSON.stringify(json).slice(0, 200)}`);
      }

      const vectors = json.embeddings.map((e) => e.values ?? []);
      if (vectors.length > 0 && vectors[0] && vectors[0].length > 0) {
        this.cachedDimensions = vectors[0].length;
      }

      return vectors;
    }

    throw new Error('Gemini embed failed after maximum retries');
  }

  async isModelAvailable(): Promise<boolean> {
    if (!this.apiKey) return false;
    try {
      const res = await this.embed(['warmup test'], { timeoutMs: 10_000 });
      return res.length > 0 && Array.isArray(res[0]);
    } catch {
      return false;
    }
  }

  async healthCheck(): Promise<HealthCheckResult> {
    const start = Date.now();
    try {
      const available = await this.isModelAvailable();
      if (!available) return { healthy: false, latencyMs: -1 };
      return { healthy: true, latencyMs: Date.now() - start };
    } catch {
      return { healthy: false, latencyMs: -1 };
    }
  }

  async getCapabilities(): Promise<BackendCapabilities> {
    let dimensions = this.outputDimensionality ?? this.cachedDimensions ?? 3072;
    if (!this.cachedDimensions && this.apiKey) {
      try {
        const testVec = await this.embed(['dimension test'], { timeoutMs: 10_000 });
        if (testVec[0]?.length) {
          dimensions = testVec[0].length;
        }
      } catch {
        // Fallback to default estimated dimensions if network test fails
      }
    }

    return {
      name: 'gemini',
      model: this.model,
      available: Boolean(this.apiKey),
      gpuAccelerated: false,
      maxBatchSize: this.batchSize,
      dimensions,
      estimatedThroughput: 'High (Cloud REST API)',
    };
  }
}
