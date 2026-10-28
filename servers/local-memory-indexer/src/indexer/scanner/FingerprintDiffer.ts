import type Database from 'better-sqlite3';
import fs from 'node:fs';
import { computeFingerprint } from '../../identity/fingerprint.js';
import { FingerprintsRepo, type FileFingerprint } from '../../storage/repositories/FingerprintsRepo.js';
import { ChunksQueueRepo } from '../../storage/repositories/ChunksQueueRepo.js';
import { SCHEMA_VERSION } from '../../constants.js';
import { defaultCpuBudget } from '../../config.js';
import { withImmediate } from '../../storage/sqlite.js';
import type { FileRecord } from './FileScanner.js';
import { FilterRules, type FilterOptions } from './FilterRules.js';

export type FileStatus = 'up_to_date' | 'pending_parse' | 'new';

export interface DiffResult {
  file_path: string;
  status: FileStatus;
}

/**
 * Diffs scanned files against stored fingerprints.
 *
 * For each file:
 *   - unchanged fingerprint (size + mtime + hash) → marks `up_to_date`, skipped.
 *   - changed or new → marks `pending_parse`; old chunks in chunks_queue → `stale`.
 *
 * Returns the subset of files that need chunking (status = pending_parse | new).
 */
export class FingerprintDiffer {
  private readonly fps: FingerprintsRepo;
  private readonly chunks: ChunksQueueRepo;

  /**
   * @param hashConcurrency How many files to hash at once. This is a CPU-bound
   *   burst, so it is a cap passed in from config rather than the core count —
   *   see IndexerConfig.hashConcurrency.
   */
  constructor(
    private readonly db: Database.Database,
    private readonly projectPath: string,
    private readonly hashConcurrency: number = defaultCpuBudget(),
  ) {
    this.fps = new FingerprintsRepo(db);
    this.chunks = new ChunksQueueRepo(db);
  }

  async diff(
    files: FileRecord[],
    force = false,
    options: FilterOptions = {},
    assertLease?: () => void,
  ): Promise<DiffResult[]> {
    const storedFps = this.fps.listByProject(this.projectPath);
    const storedMap = new Map<string, FileFingerprint>();
    for (const fp of storedFps) {
      storedMap.set(fp.file_path, fp);
    }

    const results: DiffResult[] = [];
    const pendingHash: { file: FileRecord; stored: FileFingerprint | undefined }[] = [];
    const upserts: FileFingerprint[] = [];
    
    // Fast path: size + mtime match
    for (const file of files) {
      const stored = storedMap.get(file.file_path);
      
      if (!force && stored && this.quickMatch(stored, file)) {
        if (this.isCompleted(stored)) {
          upserts.push({ ...stored, status: 'up_to_date', last_indexed_at: Date.now() });
          results.push({ file_path: file.file_path, status: 'up_to_date' });
        } else {
          // Fingerprinting does not mean parsing completed. Preserve retry state
          // so an interrupted parse is picked up by the next dispatcher run.
          if (stored.status === 'deleted') {
            upserts.push({ ...stored, status: 'pending_parse', retry_count: 0, last_indexed_at: Date.now() });
          }
          results.push({ file_path: file.file_path, status: 'pending_parse' });
        }
      } else {
        pendingHash.push({ file, stored });
      }
    }

    // Slow path: parallel hash computation, capped by config.
    const CONCURRENCY = this.hashConcurrency;
    let currentIndex = 0;
    const now = Date.now();
    const stalePaths: string[] = [];

    const worker = async () => {
      while (currentIndex < pendingHash.length) {
        const index = currentIndex++;
        const { file, stored } = pendingHash[index]!;

        let sha256: string;
        try {
          const fp = await computeFingerprint(file.file_path);
          sha256 = fp.sha256;
        } catch {
          // Unreadable file — skip silently
          results.push({ file_path: file.file_path, status: 'up_to_date' });
          continue;
        }

        if (!force && stored?.content_hash_sha256 === sha256 && this.isCompleted(stored)) {
          upserts.push({
            project_path: this.projectPath,
            file_path: file.file_path,
            size_bytes: file.size_bytes,
            mtime_ns: Number(file.mtime_ns),
            content_hash_sha256: sha256,
            status: 'up_to_date',
            last_indexed_at: now,
            schema_version: SCHEMA_VERSION,
          });
          results.push({ file_path: file.file_path, status: 'up_to_date' });
        } else if (!force && stored?.content_hash_sha256 === sha256) {
          if (stored.status === 'deleted') {
            upserts.push({ ...stored, status: 'pending_parse', retry_count: 0, last_indexed_at: now });
          }
          results.push({ file_path: file.file_path, status: 'pending_parse' });
        } else {
          upserts.push({
            project_path: this.projectPath,
            file_path: file.file_path,
            size_bytes: file.size_bytes,
            mtime_ns: Number(file.mtime_ns),
            content_hash_sha256: sha256,
            status: 'pending_parse',
            retry_count: 0,
            last_indexed_at: now,
            schema_version: SCHEMA_VERSION,
          });
          stalePaths.push(file.file_path);
          results.push({
            file_path: file.file_path,
            status: stored ? 'pending_parse' : 'new'
          });
        }
      }
    };

    const workers = Array.from(
      { length: Math.min(CONCURRENCY, pendingHash.length) },
      () => worker()
    );
    await Promise.all(workers);

    // Reconcile only missing files and files rejected by explicit filters.
    // include_globs defines a partial scan, so it must never mark other
    // existing files for deletion.
    const scannedPaths = new Set(files.map((file) => file.file_path));
    const rules = new FilterRules(this.projectPath, { ...options, includeGlobs: undefined });
    const removedPaths: string[] = [];
    for (const stored of storedFps) {
      if (scannedPaths.has(stored.file_path)) continue;
      try {
        const stat = fs.statSync(stored.file_path, { bigint: true });
        if (stat.isFile() && rules.shouldSkip(stored.file_path, Number(stat.size))) {
          removedPaths.push(stored.file_path);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') {
          removedPaths.push(stored.file_path);
        }
        // Inaccessible paths are not treated as deleted.
      }
    }
    stalePaths.push(...removedPaths);

    // Apply batch updates inside a single transaction
    assertLease?.();
    withImmediate(this.db, () => {
      for (const fp of upserts) {
        this.fps.upsert(fp);
      }
      if (stalePaths.length > 0) {
        const stmt = this.db.prepare(
          `UPDATE chunks_queue
           SET embedding_status = 'stale', updated_at = ?
           WHERE project_path = ? AND file_path = ? AND embedding_status != 'stale'`
        );
        for (const fp of stalePaths) {
          stmt.run(now, this.projectPath, fp);
        }
        const deletedStmt = this.db.prepare(
          `UPDATE file_fingerprints SET status = 'deleted', last_indexed_at = ?
           WHERE project_path = ? AND file_path = ?`,
        );
        for (const fp of removedPaths) deletedStmt.run(now, this.projectPath, fp);
      }
    });

    return results;
  }

  private quickMatch(stored: FileFingerprint, file: FileRecord): boolean {
    return (
      stored.size_bytes === file.size_bytes &&
      BigInt(stored.mtime_ns ?? 0) === file.mtime_ns
    );
  }

  private isCompleted(stored: FileFingerprint): boolean {
    return stored.status === 'parsed' || stored.status === 'up_to_date';
  }
}
