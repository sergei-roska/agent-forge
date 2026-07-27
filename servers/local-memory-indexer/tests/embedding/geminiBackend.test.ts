import { describe, it, expect, vi } from 'vitest';
import { GeminiBackend } from '../../src/indexer/embedding/backends/GeminiBackend.js';

// Key-resolution tests live in ./googleApiKey.test.ts, which redirects HOME to a
// temp directory. They used to live here and operated on the real
// `join(homedir(), '.google_api_key')` — writing over it and unlinking it in
// afterEach — so every test run destroyed the developer's actual API key.
// Never point a test at a path derived from the real homedir().

describe('GeminiBackend', () => {
  it('formats request payload properly for Gemini batch embedding', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          embeddings: [
            { values: Array(3072).fill(0.1) },
            { values: Array(3072).fill(-0.1) },
          ],
        }),
        { status: 200 },
      ),
    );

    const backend = new GeminiBackend('gemini-embedding-2.0', 'test-key-xyz', 50, 3072);
    const vectors = await backend.embed(['hello world', 'second test']);

    expect(vectors).toHaveLength(2);
    expect(vectors[0]).toHaveLength(3072);
    expect(fetchSpy).toHaveBeenCalledOnce();

    const [url, init] = fetchSpy.mock.calls[0]!;
    // 'gemini-embedding-2.0' is the user-facing alias; the API model id is 'gemini-embedding-2'.
    expect(String(url)).toContain('gemini-embedding-2:batchEmbedContents');
    expect((init?.headers as Record<string, string>)['x-goog-api-key']).toBe('test-key-xyz');

    const body = JSON.parse(String(init?.body));
    expect(body.requests).toHaveLength(2);
    expect(body.requests[0].taskType).toBe('RETRIEVAL_DOCUMENT');
    expect(body.requests[0].outputDimensionality).toBe(3072);

    fetchSpy.mockRestore();
  });
});
