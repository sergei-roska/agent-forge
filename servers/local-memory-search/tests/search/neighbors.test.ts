import { describe, expect, it, vi } from 'vitest';
import { getNeighbors } from '../../src/search/neighbors.js';
import type { ChunkRow } from '../../src/search/types.js';

const projectPath = '/project';
const filePath = '/project/src/large.ts';

function row(id: string, start: number, end = start): ChunkRow {
  return {
    chunk_id: id, project_path: projectPath, file_path: filePath,
    start_line: start, end_line: end, text: id, raw_text: id,
    language: 'typescript', class_name: null, function_name: null,
    mtime_ns: null, schema_version: '1.0',
  };
}

describe('getNeighbors', () => {
  it('selects the nearest chunks from shuffled dense rows around line 300', async () => {
    const target = row('target', 300);
    const shuffled = [row('302', 302), row('297', 297), row('301', 301), target, row('299', 299), row('298', 298)];
    const neighborWindow = vi.fn(async () => shuffled);
    const engine = {
      lance: async () => ({ getByChunkId: async () => target, neighborWindow }),
      sqlite: () => null,
    } as never;

    const result = await getNeighbors(engine, projectPath, 'target', 1, 1);
    expect(result.before.map((chunk) => chunk.chunk_id)).toEqual(['299']);
    expect(result.after.map((chunk) => chunk.chunk_id)).toEqual(['301']);
    expect(neighborWindow).toHaveBeenCalledWith(expect.any(String), filePath, target, 1, 1);
  });

  it('uses stable end-line and id order for chunks sharing a line range', async () => {
    const target = row('b', 10, 20);
    const shuffled = [row('d', 10, 20), row('c', 10, 20), row('a', 10, 20), target];
    const engine = {
      lance: async () => ({ getByChunkId: async () => target, neighborWindow: async () => shuffled }),
      sqlite: () => null,
    } as never;

    const result = await getNeighbors(engine, projectPath, 'b', 1, 2);
    expect(result.before.map((chunk) => chunk.chunk_id)).toEqual(['a']);
    expect(result.after.map((chunk) => chunk.chunk_id)).toEqual(['c', 'd']);
  });

  it('uses current pending SQLite rows when LanceDB is open but has no target', async () => {
    const previous = row('previous', 9);
    const pending = row('pending', 10);
    const following = row('following', 11);
    const sqlite = {
      getChunkById: vi.fn(() => pending),
      chunksForFile: vi.fn(() => [following, pending, previous]),
    };
    const neighborWindow = vi.fn();
    const engine = {
      lance: async () => ({ getByChunkId: async () => null, neighborWindow }),
      sqlite: () => sqlite,
    } as never;

    const result = await getNeighbors(engine, projectPath, 'pending', 1, 1);
    expect(result.target?.chunk_id).toBe('pending');
    expect(result.before.map((chunk) => chunk.chunk_id)).toEqual(['previous']);
    expect(result.after.map((chunk) => chunk.chunk_id)).toEqual(['following']);
    expect(sqlite.getChunkById).toHaveBeenCalledWith(projectPath, 'pending');
    expect(neighborWindow).not.toHaveBeenCalled();
  });

  it('does not resurrect stale SQLite rows excluded by the reader', async () => {
    const sqlite = { getChunkById: vi.fn(() => null), chunksForFile: vi.fn(() => []) };
    const engine = {
      lance: async () => ({ getByChunkId: async () => null, neighborWindow: vi.fn() }),
      sqlite: () => sqlite,
    } as never;

    const result = await getNeighbors(engine, projectPath, 'stale', 1, 1);
    expect(result.target).toBeNull();
    expect(sqlite.getChunkById).toHaveBeenCalledWith(projectPath, 'stale');
  });

  it('returns the primary target with a warning when neighbor reads fail', async () => {
    const target = row('target', 10);
    const engine = {
      lance: async () => ({ getByChunkId: async () => target, neighborWindow: async () => { throw new Error('offline'); } }),
      sqlite: () => null,
    } as never;

    const result = await getNeighbors(engine, projectPath, 'target', 1, 1);
    expect(result.target?.chunk_id).toBe('target');
    expect(result.before).toEqual([]);
    expect(result.warnings).toContain('neighbor_read_unavailable: file chunks could not be read from LanceDB.');
  });
});
