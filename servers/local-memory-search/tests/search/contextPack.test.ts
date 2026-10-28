import { describe, expect, it } from 'vitest';
import { buildContextPack } from '../../src/search/contextPack.js';
import type { ChunkRow, ScoredResult } from '../../src/search/types.js';

const projectPath = '/project';

function scored(id: string, filePath: string, text: string): ScoredResult {
  const row: ChunkRow = {
    chunk_id: id, project_path: projectPath, file_path: filePath,
    start_line: 1, end_line: 1, text, raw_text: text,
    language: 'typescript', class_name: null, function_name: null, mtime_ns: null,
    schema_version: '1.0',
  };
  return { row, score: 1, score_vector: 1, score_fts: 0, identifier_boost: 0,
    recency_multiplier: 1, rank_vector: 1, rank_fts: null };
}

const params = {
  query: 'needle', projectPath, maxFiles: 4, maxChars: 5,
  includeNeighbors: false, neighborHops: 1, rerank: false,
  truncateStrategy: 'head' as const, alpha: 0.5,
};

describe('buildContextPack budgets and warnings', () => {
  it('counts emitted text only and lists only files with excerpts', async () => {
    const engine = {
      retrieve: async () => ({
        results: [scored('a', '/project/a.ts', 'abcdefgh'), scored('b', '/project/b.ts', 'also long')],
        stats: { warnings: [], mode: 'hybrid', alpha: 0.5, rrf_k: 60, gap_cutoff_applied: false, candidate_count: 2 },
        empty: false,
      }),
    } as never;

    const pack = await buildContextPack(engine, params);
    expect(pack.budget.used_chars).toBe(5);
    expect(pack.excerpts.reduce((sum, excerpt) => sum + excerpt.text.length, 0)).toBe(5);
    expect(pack.files.map((file) => file.file_path)).toEqual(['/project/a.ts']);
  });

  it('propagates degraded neighbor warnings while keeping the primary excerpt', async () => {
    const primary = scored('a', '/project/a.ts', 'main chunk');
    const engine = {
      retrieve: async () => ({
        results: [primary],
        stats: { warnings: [], mode: 'hybrid', alpha: 0.5, rrf_k: 60, gap_cutoff_applied: false, candidate_count: 1 },
        empty: false,
      }),
      lance: async () => ({
        getByChunkId: async () => primary.row,
        neighborWindow: async () => { throw new Error('unavailable'); },
      }),
      sqlite: () => null,
    } as never;

    const pack = await buildContextPack(engine, {
      ...params, maxChars: 40, includeNeighbors: true,
    });
    expect(pack.excerpts.map((excerpt) => excerpt.chunk_id)).toEqual(['a']);
    expect(pack.warnings).toContain('neighbor_read_unavailable: file chunks could not be read from LanceDB.');
  });
});
