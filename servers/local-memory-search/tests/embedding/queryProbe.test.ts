import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_OPENROUTER_EMBED_MODEL } from '../../src/constants.js';
import { QueryEmbedder } from '../../src/embedding/QueryEmbedder.js';
import type { EmbedRequirement } from '../../src/embedding/requirement.js';
import type { SearchConfig } from '../../src/config.js';

const config: SearchConfig = {
  dataRoot: '/tmp/local-memory-search-probe',
  defaultProjectPath: '/tmp/local-memory-search-probe',
  openrouterBaseUrl: 'https://mock.openrouter',
  openrouterApiKey: 'test-key',
  rerankModel: 'mock-reranker',
  schemaVersion: '1.0',
};

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env['OLLAMA_BASE_URL'];
});

describe('QueryEmbedder.probe', () => {
  it('probes the requested OpenRouter model and validates the required dimension', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      data: [{ embedding: [0.1, 0.2, 0.3], index: 0 }],
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const requirement: EmbedRequirement = {
      backend: 'openrouter', model: 'acme/index-model', vectorDim: 3, source: 'provenance',
    };

    const result = await new QueryEmbedder(config).probe(requirement);

    expect(result).toMatchObject({ available: true, backend: 'openrouter', model: 'acme/index-model', vector_dim: 3 });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({ model: 'acme/index-model' });
  });

  it('probes the requested Ollama model instead of the default provider', async () => {
    process.env['OLLAMA_BASE_URL'] = 'http://mock-ollama:11434';
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ embeddings: [[0.4, 0.5]] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const requirement: EmbedRequirement = {
      backend: 'ollama', model: 'local/index-model', vectorDim: 2, source: 'provenance',
    };

    const result = await new QueryEmbedder(config).probe(requirement);

    expect(result).toMatchObject({ available: true, backend: 'ollama', model: 'local/index-model', vector_dim: 2 });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('http://mock-ollama:11434/api/embed');
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({ model: 'local/index-model' });
  });

  it('reports malformed cardinality, nonfinite vectors, and wrong dimensions as unavailable', async () => {
    const malformedResponses = [
      { data: [{ embedding: [0.1] }, { embedding: [0.2] }] },
      { data: [{ embedding: [Number.NaN, 0.2] }] },
      { data: [{ embedding: [0.1] }] },
    ];
    const requirement: EmbedRequirement = {
      backend: 'openrouter', model: 'acme/index-model', vectorDim: 2, source: 'provenance',
    };

    for (const body of malformedResponses) {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })));
      const result = await new QueryEmbedder(config).probe(requirement);
      expect(result.available).toBe(false);
      expect(result.error).toBeTruthy();
      vi.unstubAllGlobals();
    }
  });

  it('preserves the default OpenRouter probe behavior', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2], index: 0 }] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await new QueryEmbedder(config).probe();

    expect(result).toMatchObject({ available: true, backend: 'openrouter', model: DEFAULT_OPENROUTER_EMBED_MODEL, vector_dim: 2 });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({ model: DEFAULT_OPENROUTER_EMBED_MODEL });
  });
});
