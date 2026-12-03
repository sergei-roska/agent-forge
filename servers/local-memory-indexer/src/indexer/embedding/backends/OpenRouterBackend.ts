import {
  DEFAULT_BATCH_SIZE_OPENROUTER,
  DEFAULT_OPENROUTER_EMBED_MODEL,
} from '../../../constants.js';
import { getConfig } from '../../../config.js';
import type {
  EmbeddingBackend,
  EmbedOptions,
  HealthCheckResult,
  BackendCapabilities,
} from '../EmbeddingBackend.js';
import { resolveOpenRouterApiKey } from '@agent-forge/local-memory-shared';

export class OpenRouterBackend implements EmbeddingBackend {
  readonly name = 'openrouter' as const;
  readonly batchSize: number;
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private cachedDimensions: number | null = null;
  readonly model: string;

  constructor(
    model: string = DEFAULT_OPENROUTER_EMBED_MODEL,
    apiKey?: string,
    batchSize?: number,
    baseUrl?: string,
  ) {
    this.batchSize = batchSize ?? DEFAULT_BATCH_SIZE_OPENROUTER;
    this.apiKey = apiKey ?? resolveOpenRouterApiKey();
    const cfg = getConfig();
    this.baseUrl = (baseUrl ?? cfg.openrouterBaseUrl ?? 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
    this.model = model;
  }

  async embed(texts: string[], opts?: EmbedOptions): Promise<number[][]> {
    if (!this.apiKey) {
      throw new Error('OpenRouter API key is missing. Store it in the keyring (see local-memory-indexer README) or set OPENROUTER_API_KEY.');
    }

    if (texts.length === 0) {
      return [];
    }

    const timeoutMs = opts?.timeoutMs ?? 60_000;
    const url = `${this.baseUrl}/embeddings`;

    const payload = {
      model: this.model,
      input: texts,
    };

    const maxRetries = 5;
    let attempt = 0;

    while (attempt < maxRetries) {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.apiKey}`,
          'HTTP-Referer': 'https://github.com/agent-forge',
          'X-Title': 'Agent Forge Local Memory Indexer',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.status === 429) {
        attempt++;
        if (attempt >= maxRetries) {
          const errText = await res.text();
          throw new Error(`OpenRouter embed rate limit exceeded (HTTP 429 after ${maxRetries} retries): ${errText.slice(0, 300)}`);
        }
        const retryAfterHeader = res.headers.get('retry-after');
        const backoffMs = retryAfterHeader ? Number(retryAfterHeader) * 1000 : Math.min(2000 * Math.pow(2, attempt - 1), 20000);
        await new Promise((r) => setTimeout(r, backoffMs));
        continue;
      }

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`OpenRouter embed failed HTTP ${res.status}: ${errText.slice(0, 300)}`);
      }

      const json = (await res.json()) as {
        data?: { embedding: number[]; index: number }[];
      };

      if (!Array.isArray(json.data)) {
        throw new Error(`Unexpected OpenRouter response shape: ${JSON.stringify(json).slice(0, 200)}`);
      }

      if (json.data.length !== texts.length) {
        throw new Error(`OpenRouter returned ${json.data.length} embeddings for ${texts.length} inputs`);
      }

      const byIndex: number[][] = new Array(texts.length);
      for (const item of json.data) {
        if (!Number.isInteger(item?.index) || item.index < 0 || item.index >= texts.length || byIndex[item.index] !== undefined) {
          throw new Error(`OpenRouter returned invalid or duplicate embedding index: ${String(item?.index)}`);
        }
        if (!Array.isArray(item.embedding) || item.embedding.length === 0 || item.embedding.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
          throw new Error(`OpenRouter returned an invalid embedding at index ${item.index}`);
        }
        byIndex[item.index] = item.embedding;
      }
      if (byIndex.some((vector) => vector === undefined)) {
        throw new Error('OpenRouter response is missing one or more embedding indexes');
      }

      const vectors = byIndex;
      const dimensions = vectors[0]!.length;
      if (vectors.some((vector) => vector.length !== dimensions)) {
        throw new Error('OpenRouter returned embeddings with inconsistent dimensions');
      }

      this.cachedDimensions = dimensions;

      return vectors;
    }

    throw new Error('OpenRouter embed failed after maximum retries');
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
    const dimensions = this.cachedDimensions ?? 4096;
    return {
      name: 'openrouter',
      model: this.model,
      available: Boolean(this.apiKey),
      gpuAccelerated: false,
      maxBatchSize: this.batchSize,
      dimensions,
      estimatedThroughput: 'High (Cloud REST API)',
    };
  }
}
