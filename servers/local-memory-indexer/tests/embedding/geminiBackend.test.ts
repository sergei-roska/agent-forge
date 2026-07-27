import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { resolveGoogleApiKey } from '../../src/indexer/embedding/googleApiKey.js';
import { GeminiBackend } from '../../src/indexer/embedding/backends/GeminiBackend.js';
import { existsSync, writeFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

describe('Gemini API key resolution', () => {
  const originalEnv = process.env;
  const keyFilePath = join(homedir(), '.google_api_key');
  let keyFileCreated = false;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env['GEMINI_API_KEY'];
    delete process.env['GOOGLE_API_KEY'];
  });

  afterEach(() => {
    process.env = originalEnv;
    if (keyFileCreated && existsSync(keyFilePath)) {
      try {
        unlinkSync(keyFilePath);
      } catch {
        // ignore cleanup error
      }
      keyFileCreated = false;
    }
  });

  it('reads API key from GEMINI_API_KEY env var', () => {
    process.env['GEMINI_API_KEY'] = 'test-env-key-123';
    expect(resolveGoogleApiKey()).toBe('test-env-key-123');
  });

  it('reads API key from GOOGLE_API_KEY env var if GEMINI_API_KEY is not set', () => {
    process.env['GOOGLE_API_KEY'] = 'test-google-key-456';
    expect(resolveGoogleApiKey()).toBe('test-google-key-456');
  });

  it('reads API key from ~/.google_api_key file ignoring comment lines', () => {
    writeFileSync(keyFilePath, '# comment line\n\n  test-file-key-789  \n# trailing comment');
    keyFileCreated = true;
    expect(resolveGoogleApiKey()).toBe('test-file-key-789');
  });
});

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
    expect(String(url)).toContain('gemini-embedding-2.0:batchEmbedContents');
    expect((init?.headers as Record<string, string>)['x-goog-api-key']).toBe('test-key-xyz');

    const body = JSON.parse(String(init?.body));
    expect(body.requests).toHaveLength(2);
    expect(body.requests[0].taskType).toBe('RETRIEVAL_DOCUMENT');
    expect(body.requests[0].outputDimensionality).toBe(3072);

    fetchSpy.mockRestore();
  });
});
