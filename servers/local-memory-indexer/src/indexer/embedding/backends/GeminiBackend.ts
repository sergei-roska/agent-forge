import { DEFAULT_BATCH_SIZE_GEMINI } from '../../../constants.js';
import { getConfig } from '../../../config.js';
import type {
  EmbeddingBackend,
  EmbedOptions,
  HealthCheckResult,
  BackendCapabilities,
} from '../EmbeddingBackend.js';
import { resolveGoogleApiKey } from '../googleApiKey.js';
import { SlidingWindowRateLimiter, estimateTokensForTexts } from '../rateLimiter.js';

export class GeminiBackend implements EmbeddingBackend {
  readonly name = 'gemini' as const;
  readonly batchSize: number;
  private readonly apiKey: string | undefined;
  private readonly normalizedModel: string;
  private cachedDimensions: number | null = null;
  private readonly rateLimiter: SlidingWindowRateLimiter;
  readonly model: string;

  constructor(
    model: string = 'gemini-embedding-2',
    apiKey?: string,
    batchSize?: number,
    private readonly outputDimensionality?: number,
    maxRpm?: number,
    maxTpm?: number,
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

    const cfg = getConfig();
    const effectiveRpm = maxRpm ?? cfg.geminiMaxRpm;
    const effectiveTpm = maxTpm ?? cfg.geminiMaxTpm;
    this.rateLimiter = new SlidingWindowRateLimiter({ maxRpm: effectiveRpm, maxTpm: effectiveTpm });
  }

  async embed(texts: string[], opts?: EmbedOptions): Promise<number[][]> {
    if (!this.apiKey) {
      throw new Error('Gemini API Key is missing. Set GEMINI_API_KEY env var or add key to ~/.google_api_key');
    }

    if (texts.length === 0) {
      return [];
    }

    // Auto-split batch if total estimated tokens exceed the max TPM limit
    const estimatedTokens = estimateTokensForTexts(texts);
    const { maxTpm } = this.rateLimiter.limits;
    if (estimatedTokens > maxTpm && texts.length > 1) {
      const mid = Math.floor(texts.length / 2);
      const leftVecs = await this.embed(texts.slice(0, mid), opts);
      const rightVecs = await this.embed(texts.slice(mid), opts);
      return [...leftVecs, ...rightVecs];
    }

    // Acquire budget from rate limiter (handles sliding-window RPM and TPM pacing)
    await this.rateLimiter.acquire(1, estimatedTokens);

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
    const dimensions = this.outputDimensionality ?? this.cachedDimensions ?? 3072;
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

