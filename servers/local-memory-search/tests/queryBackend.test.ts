import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveEmbedRequirement, describeRequirement } from '../src/embedding/requirement.js';
import { QueryEmbedder } from '../src/embedding/QueryEmbedder.js';
import { ErrorCode } from '../src/errors/codes.js';

describe('query encoder is dictated by the index, not by config', () => {
  describe('resolveEmbedRequirement', () => {
    it('uses recorded provenance as the authority and normalizes openrouter', () => {
      const req = resolveEmbedRequirement(
        { embed_backend: 'openrouter', embed_model: 'qwen/qwen3-embedding-8b', vector_dim: 4096 },
        4096,
      );
      expect(req).toMatchObject({
        backend: 'openrouter', model: 'qwen/qwen3-embedding-8b', source: 'provenance',
      });
      expect(req!.vectorDim).toBe(4096);
    });

    it('normalizes legacy gemini provenance to openrouter', () => {
      const req = resolveEmbedRequirement(
        { embed_backend: 'gemini', embed_model: 'gemini-embedding-2', vector_dim: 3072 },
        3072,
      );
      expect(req).toMatchObject({
        backend: 'openrouter', model: 'gemini-embedding-2', source: 'provenance',
      });
      expect(req!.vectorDim).toBe(3072);
    });

    it('follows provenance to ollama for legacy ollama indexes', () => {
      const req = resolveEmbedRequirement(
        { embed_backend: 'ollama', embed_model: 'qwen3-embedding:4b', vector_dim: 2560 },
        2560,
      );
      expect(req).toMatchObject({ backend: 'ollama', model: 'qwen3-embedding:4b', source: 'provenance' });
    });

    it('prefers the table dimension when it disagrees with the recorded one', () => {
      const req = resolveEmbedRequirement(
        { embed_backend: 'openrouter', embed_model: 'qwen/qwen3-embedding-8b', vector_dim: 4096 },
        2048,
      );
      expect(req!.vectorDim).toBe(2048);
    });

    it('infers the encoder from the vector dimension for pre-provenance indexes', () => {
      expect(resolveEmbedRequirement(null, 4096)).toMatchObject({
        backend: 'openrouter', model: 'qwen/qwen3-embedding-8b', source: 'inferred_from_dimension',
      });
      expect(resolveEmbedRequirement(null, 2560)).toMatchObject({
        backend: 'ollama', model: 'qwen3-embedding:4b', source: 'inferred_from_dimension',
      });
      expect(resolveEmbedRequirement(null, 3072)).toMatchObject({
        backend: 'gemini', model: 'gemini-embedding-2', source: 'inferred_from_dimension',
      });
    });

    it('returns null when nothing identifies the encoder', () => {
      expect(resolveEmbedRequirement(null, undefined)).toBeNull();
      expect(resolveEmbedRequirement(null, 999)).toBeNull();
    });

    it('ignores an unrecognised backend name in provenance', () => {
      expect(
        resolveEmbedRequirement(
          { embed_backend: 'transformers_js', embed_model: 'whatever', vector_dim: 1024 },
          1024,
        ),
      ).toBeNull();
    });

    it('describes a requirement readably', () => {
      const req = resolveEmbedRequirement(null, 4096)!;
      expect(describeRequirement(req)).toBe('openrouter / qwen/qwen3-embedding-8b / dim 4096');
    });
  });

  describe('QueryEmbedder', () => {
    const saved = { ...process.env };
    let emptyHome: string;

    beforeEach(() => {
      delete process.env['OPENROUTER_API_KEY'];
      delete process.env['OPENAI_API_KEY'];
      delete process.env['OPENROUTER_API_KEY_FILE'];
      emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lms-nokey-'));
      process.env['HOME'] = emptyHome;
    });

    afterEach(() => {
      fs.rmSync(emptyHome, { recursive: true, force: true });
      process.env = { ...saved };
    });

    it('does not try another backend when the required one fails', async () => {
      process.env['OLLAMA_BASE_URL'] = 'http://127.0.0.1:9';
      const embedder = new QueryEmbedder();
      const err = await embedder
        .embed('query', {
          backend: 'ollama', model: 'qwen3-embedding:4b', vectorDim: 2560, source: 'provenance',
        })
        .catch((e) => e);

      expect(err.code).toBe(ErrorCode.EMBEDDING_BACKEND_UNAVAILABLE);
      expect(err.message).toContain('No other backend was tried');
      expect(err.details).toMatchObject({ backend: 'ollama' });
    });

    it('reports a missing OpenRouter key', async () => {
      const embedder = new QueryEmbedder();
      const err = await embedder
        .embed('query', {
          backend: 'openrouter', model: 'qwen/qwen3-embedding-8b', vectorDim: 4096, source: 'provenance',
        })
        .catch((e) => e);

      expect(err.code).toBe(ErrorCode.EMBEDDING_BACKEND_UNAVAILABLE);
      expect(err.message).toMatch(/no OpenRouter API key/i);
      expect(err.details).toMatchObject({ backend: 'openrouter' });
    });
  });
});
