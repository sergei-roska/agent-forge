import type Database from 'better-sqlite3';

/**
 * Provenance of the vectors stored for a project: which backend and model
 * produced them, and at what dimension. One row per project.
 *
 * This is deliberately separate from `index_runs.backend_used` — a run records
 * what one invocation happened to use, whereas this records what the index
 * *is*. Mixing vectors from two backends silently destroys search quality, so
 * every embedding run is gated against this row.
 */
export interface IndexMeta {
  project_path: string;
  embed_backend: string;
  embed_model: string;
  vector_dim: number;
  created_at: number;
  updated_at: number;
}

export class IndexMetaRepo {
  constructor(private readonly db: Database.Database) {}

  get(projectPath: string): IndexMeta | undefined {
    return this.db
      .prepare('SELECT * FROM index_meta WHERE project_path = ?')
      .get(projectPath) as IndexMeta | undefined;
  }

  /**
   * Records the backend that produced this index. Idempotent: re-recording the
   * same backend only bumps updated_at, so created_at keeps marking when the
   * current vector space was established.
   */
  upsert(meta: Omit<IndexMeta, 'created_at' | 'updated_at'>): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO index_meta (project_path, embed_backend, embed_model, vector_dim, created_at, updated_at)
         VALUES (@project_path, @embed_backend, @embed_model, @vector_dim, @now, @now)
         ON CONFLICT(project_path) DO UPDATE SET
          embed_backend = excluded.embed_backend,
          embed_model   = excluded.embed_model,
          vector_dim    = excluded.vector_dim,
          updated_at    = excluded.updated_at`,
      )
      .run({ ...meta, now });
  }

  clear(projectPath: string): void {
    this.db.prepare('DELETE FROM index_meta WHERE project_path = ?').run(projectPath);
  }
}
