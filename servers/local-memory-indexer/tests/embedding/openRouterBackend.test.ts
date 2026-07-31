import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { OpenRouterBackend } from '../../src/indexer/embedding/backends/OpenRouterBackend.js';

describe('OpenRouterBackend', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('throws error when API key is missing', async () => {
    const backend = new OpenRouterBackend('openai/text-embedding-3-small', undefined, 20);
    await expect(backend.embed(['test'])).rejects.toThrow(/OpenRouter API Key is missing/);
  });

  it('posts correct payload and formats embeddings', async () => {
    const fakeVectors = [
      [0.1, 0.2, 0.3],
      [0.4, 0.5, 0.6],
    ];

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          { index: 1, embedding: fakeVectors[1] },
          { index: 0, embedding: fakeVectors[0] },
        ],
      }),
    } as Response);

    const backend = new OpenRouterBackend('openai/text-embedding-3-small', 'test-or-key', 20);
    const result = await backend.embed(['text 1', 'text 2']);

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(result).toEqual(fakeVectors);
  });

  it('reports capabilities correctly', async () => {
    const backend = new OpenRouterBackend('google/gemini-embedding-2', 'test-or-key', 20);
    const caps = await backend.getCapabilities();

    expect(caps.name).toBe('openrouter');
    expect(caps.model).toBe('google/gemini-embedding-2');
    expect(caps.available).toBe(true);
    expect(caps.dimensions).toBe(3072);
  });
});
