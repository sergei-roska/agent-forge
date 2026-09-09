import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rerankWithLlm } from '../src/search/reranker.js';
import type { ScoredResult } from '../src/search/types.js';

function makeCandidate(id: string, text: string, score: number): ScoredResult {
  return {
    row: {
      chunk_id: id,
      project_path: '/proj',
      file_path: `/proj/${id}.ts`,
      start_line: 1,
      end_line: 10,
      text,
      raw_text: text,
      language: 'ts',
      class_name: null,
      function_name: null,
      mtime_ns: 1000,
    },
    score,
    score_vector: score,
    score_fts: score,
  };
}

describe('OpenRouter Reranker', () => {
  const originalFetch = globalThis.fetch;
  const savedEnv = { ...process.env };
  let fakeHome: string;

  beforeEach(() => {
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lms-reranker-'));
    process.env['HOME'] = fakeHome;
    process.env['OPENROUTER_API_KEY'] = 'test-key';
  });

  afterEach(() => {
    fs.rmSync(fakeHome, { recursive: true, force: true });
    globalThis.fetch = originalFetch;
    process.env = { ...savedEnv };
    vi.restoreAllMocks();
  });

  it('returns applied false for single result or empty', async () => {
    const single = [makeCandidate('c1', 'hello', 0.8)];
    const res = await rerankWithLlm('query', single);
    expect(res.applied).toBe(false);
    expect(res.results).toEqual(single);
  });

  it('returns applied false when no API key', async () => {
    delete process.env['OPENROUTER_API_KEY'];
    delete process.env['OPENAI_API_KEY'];
    const candidates = [
      makeCandidate('c1', 'first text', 0.9),
      makeCandidate('c2', 'second text', 0.8),
    ];
    const res = await rerankWithLlm('query', candidates);
    expect(res.applied).toBe(false);
    expect(res.results).toEqual(candidates);
  });

  it('reorders candidates according to relevance_score descending', async () => {
    const candidates = [
      makeCandidate('c1', 'function foo() {}', 0.9),
      makeCandidate('c2', 'function bar() {}', 0.8),
      makeCandidate('c3', 'function baz() {}', 0.7),
    ];

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [
          { index: 1, relevance_score: 0.95 },
          { index: 2, relevance_score: 0.85 },
          { index: 0, relevance_score: 0.40 },
        ],
      }),
    } as Response);

    const outcome = await rerankWithLlm('bar function', candidates);

    expect(outcome.applied).toBe(true);
    expect(outcome.results.map((r) => r.row.chunk_id)).toEqual(['c2', 'c3', 'c1']);
  });

  it('falls back to original order when API fails', async () => {
    const candidates = [
      makeCandidate('c1', 'first', 0.9),
      makeCandidate('c2', 'second', 0.8),
    ];

    globalThis.fetch = vi.fn().mockRejectedValue(new Error('Network error'));

    const outcome = await rerankWithLlm('query', candidates);
    expect(outcome.applied).toBe(false);
    expect(outcome.results).toEqual(candidates);
  });
});
