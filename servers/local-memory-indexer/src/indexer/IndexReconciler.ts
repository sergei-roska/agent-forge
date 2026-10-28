import type Database from 'better-sqlite3';
import { openExistingChunksTable } from '../storage/lancedb.js';
import { ChunksQueueRepo } from '../storage/repositories/ChunksQueueRepo.js';
import { GraphRepo } from '../storage/repositories/GraphRepo.js';
import { withImmediate } from '../storage/sqlite.js';

const CLEANUP_BATCH_SIZE = 500;

/**
 * Removes vectors and relational state for files that were successfully
 * re-parsed, deleted, or newly excluded. Stale queue rows are the durable
 * checkpoint: they remain until vector deletion succeeds.
 */
export async function reconcileIndex(
  projectPath: string,
  db: Database.Database,
  assertLease?: () => void,
): Promise<void> {
  const chunks = new ChunksQueueRepo(db);
  const graph = new GraphRepo(db);
  const table = await openExistingChunksTable(projectPath);
  assertLease?.();

  while (true) {
    // Keep the previously indexed vectors searchable while a replacement
    // file is still pending or has failed parsing.
    const eligible = chunks.getReconciliableStale(projectPath, CLEANUP_BATCH_SIZE);
    if (eligible.length === 0) break;

    const chunkIds = eligible.map((row) => row.chunk_id);
    if (table) {
      const quotedIds = chunkIds.map((id) => `'${id.replaceAll("'", "''")}'`).join(', ');
      assertLease?.();
      await table.delete(`chunk_id IN (${quotedIds})`);
      assertLease?.();
    }

    // Vector deletion must finish first. Relational rows remain stale if it
    // fails, so the next reconciliation retries the same IDs.
    assertLease?.();
    withImmediate(db, () => {
      assertLease?.();
      graph.deleteByChunkIds(projectPath, chunkIds);
      assertLease?.();
      chunks.deleteByChunkIds(projectPath, chunkIds);
    });
  }

  // A deleted/excluded fingerprint is only the checkpoint for cleanup. Drop
  // it once every corresponding stale queue row has been removed.
  const deletedPaths = db.prepare(
    `SELECT file_path FROM file_fingerprints
     WHERE project_path = ? AND status = 'deleted'
       AND NOT EXISTS (
         SELECT 1 FROM chunks_queue
         WHERE chunks_queue.project_path = file_fingerprints.project_path
           AND chunks_queue.file_path = file_fingerprints.file_path
       )`,
  ).all(projectPath) as { file_path: string }[];
  assertLease?.();
  withImmediate(db, () => {
    for (const { file_path } of deletedPaths) {
      assertLease?.();
      // Some graph nodes may have no matching chunk, so remove the whole file
      // graph only after its vectors and queued chunks have been cleaned.
      graph.deleteByFile(projectPath, file_path);
      assertLease?.();
      db.prepare('DELETE FROM file_fingerprints WHERE project_path = ? AND file_path = ? AND status = \'deleted\'')
        .run(projectPath, file_path);
    }
  });
}
