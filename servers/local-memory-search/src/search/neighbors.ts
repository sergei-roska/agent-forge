import type { SearchEngine } from './SearchEngine.js';
import type { ChunkRow } from './types.js';
import { buildWherePredicate } from '../storage/filters.js';

export interface NeighborResult {
  target: ChunkRow | null;
  before: ChunkRow[];
  after: ChunkRow[];
  warnings: string[];
}

/** Resolve nearest adjacent chunks in the same project, schema and file. */
export async function getNeighbors(
  engine: SearchEngine,
  projectPath: string,
  chunkId: string,
  before: number,
  after: number,
): Promise<NeighborResult> {
  const warnings: string[] = [];
  const where = buildWherePredicate(projectPath);
  let target: ChunkRow | null = null;
  let fileChunks: ChunkRow[] = [];

  let lance = null;
  try {
    lance = await engine.lance(projectPath);
  } catch {
    warnings.push('neighbor_read_unavailable: LanceDB could not be refreshed.');
  }

  if (lance) {
    try {
      target = await lance.getByChunkId(chunkId, where);
      if (target) {
        try {
          fileChunks = await lance.neighborWindow(where, target.file_path, target, before, after);
        } catch {
          // Keep the usable primary hit; never substitute potentially stale
          // queue data when the current LanceDB target was successfully read.
          fileChunks = [target];
          warnings.push('neighbor_read_unavailable: file chunks could not be read from LanceDB.');
        }
      }
    } catch {
      warnings.push('neighbor_read_unavailable: target chunk could not be read from LanceDB.');
    }
  }

  if (!target) {
    // SQLiteReader filters stale, superseded, and incompatible queue rows, so
    // it can supply current pending chunks that have not reached LanceDB yet.
    try {
      const sqlite = engine.sqlite(projectPath);
      if (sqlite) {
        target = sqlite.getChunkById(projectPath, chunkId);
        if (target) fileChunks = sqlite.chunksForFile(projectPath, target.file_path);
      }
    } catch {
      warnings.push('neighbor_read_unavailable: SQLite fallback could not read chunks.');
    }
  }

  if (!target) return { target: null, before: [], after: [], warnings };

  const ordered = dedupeOrdered(fileChunks, target);
  const idx = ordered.findIndex((c) => c.chunk_id === target!.chunk_id);
  const beforeChunks = idx > 0 ? ordered.slice(Math.max(0, idx - Math.max(0, before)), idx) : [];
  const afterChunks = idx >= 0 ? ordered.slice(idx + 1, idx + 1 + Math.max(0, after)) : [];
  return { target, before: beforeChunks, after: afterChunks, warnings };
}

function dedupeOrdered(chunks: ChunkRow[], target: ChunkRow): ChunkRow[] {
  const map = new Map<string, ChunkRow>();
  for (const c of chunks) map.set(c.chunk_id, c);
  map.set(target.chunk_id, target);
  return [...map.values()].sort(compareChunks);
}

function compareChunks(a: ChunkRow, b: ChunkRow): number {
  return compareNullable(a.start_line, b.start_line)
    || compareNullable(a.end_line, b.end_line)
    || (a.chunk_id < b.chunk_id ? -1 : a.chunk_id > b.chunk_id ? 1 : 0);
}

function compareNullable(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a - b;
}
