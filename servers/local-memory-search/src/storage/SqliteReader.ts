import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { sqliteDbPath } from '@agent-forge/local-memory-shared';
import { SCHEMA_VERSION } from '../constants.js';
import type { ChunkRow } from '../search/types.js';
import type { MetadataFilters } from '../search/types.js';
import { ReadOnlyViolationError } from '../errors/codes.js';
import { escapeLikeLiteral, isoToEpochNs } from './filters.js';

interface QueueRow {
  chunk_id: string;
  project_path: string;
  file_path: string;
  start_line: number | null;
  end_line: number | null;
  raw_text: string | null;
  enriched_text: string | null;
  content_hash: string | null;
  ast_metadata: string | null;
  embedding_status: string | null;
  mtime_ns?: number | null;
  created_at: number | null;
  schema_version: string;
}

interface AstMeta {
  language?: string;
  node_type?: string;
  class_name?: string;
  function_name?: string;
  symbol_path?: string;
  tags?: string[];
}

function parseAst(json: string | null): AstMeta {
  if (!json) return {};
  try {
    return JSON.parse(json) as AstMeta;
  } catch {
    return {};
  }
}

function queueRowTags(row: QueueRow): string[] {
  const astTags = parseAst(row.ast_metadata).tags;
  if (Array.isArray(astTags)) return astTags;
  const section = /\[TAGS\]\s*([\s\S]*?)(?=\[CODE\]|$)/i.exec(row.enriched_text ?? '')?.[1];
  return section ? section.split(',').map((tag) => tag.trim()).filter(Boolean) : [];
}

function queueRowToChunk(r: QueueRow): ChunkRow {
  const ast = parseAst(r.ast_metadata);
  return {
    chunk_id:         r.chunk_id,
    project_path:     r.project_path,
    file_path:        r.file_path,
    start_line:       r.start_line,
    end_line:         r.end_line,
    text:             r.enriched_text ?? r.raw_text,
    raw_text:         r.raw_text,
    language:         ast.language ?? null,
    node_type:        ast.node_type ?? null,
    class_name:       ast.class_name ?? null,
    function_name:    ast.function_name ?? null,
    symbol_path:      ast.symbol_path ?? null,
    content_hash:     r.content_hash,
    mtime_ns:         r.mtime_ns ?? null,
    last_commit_hash: null,
    tags:             null,
    summary:          null,
    schema_version:   r.schema_version,
    indexed_at:       r.created_at,
  };
}

export interface SqliteHit {
  row: ChunkRow;
  /** Number of distinct query terms found in raw_text (LIKE fallback score). */
  rawScore: number;
}

/** What produced the project's vectors, as recorded by the indexer. */
export interface IndexProvenanceRow {
  embed_backend: string;
  embed_model: string;
  vector_dim: number;
}

export interface IndexStatsSnapshot {
  vector_count: number;
  last_ivf_rebuild_at: number;
  indexed_files: number;
  pending_chunks: number;
  embedded_chunks: number;
  last_indexed_at: number | null;
}

/**
 * Read-only accessor over the shared SQLite `state.db` (Spec 08.2 §2.2 / §3).
 *
 * Opened with `{ readonly: true }` plus `PRAGMA query_only = ON` as
 * belt-and-suspenders. Used for the keyword fallback (chunks_queue.raw_text),
 * recency mtime, and index statistics. Never writes.
 */
export class SqliteReader {
  private readonly stmts = new Map<string, Database.Statement>();
  private readonly identity: { dev: number; ino: number };

  private constructor(private readonly dbPath: string, private readonly db: Database.Database) {
    const stat = fs.statSync(dbPath);
    this.identity = { dev: stat.dev, ino: stat.ino };
  }

  private getStmt(key: string, sql: string): Database.Statement {
    let stmt = this.stmts.get(key);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.stmts.set(key, stmt);
    }
    return stmt;
  }

  static exists(projectPath: string): boolean {
    return fs.existsSync(sqliteDbPath(projectPath));
  }

  /** Open read-only; returns null if the state DB is missing or unopenable. */
  static open(projectPath: string): SqliteReader | null {
    const dbPath = sqliteDbPath(projectPath);
    if (!fs.existsSync(dbPath)) return null;
    let db: Database.Database | undefined;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
      db.pragma('query_only = ON');
      return new SqliteReader(dbPath, db);
    } catch {
      try { db?.close(); } catch { /* Ignore cleanup errors on an already failed open. */ }
      return null;
    }
  }

  /** True while the pathname still refers to the database file this reader opened. */
  isCurrent(projectPath?: string): boolean {
    try {
      if (projectPath && path.resolve(sqliteDbPath(projectPath)) !== path.resolve(this.dbPath)) return false;
      const stat = fs.statSync(this.dbPath);
      return stat.dev === this.identity.dev && stat.ino === this.identity.ino;
    } catch {
      return false;
    }
  }

  /** SQLite generation counter for commits made by other connections. */
  revisionToken(): string {
    const dataVersion = this.db.pragma('data_version', { simple: true }) as number;
    return `${this.identity.dev}:${this.identity.ino}:${dataVersion}`;
  }

  /**
   * SQLite LIKE fallback over chunks_queue.raw_text (Spec 08.2 §5.4 / §5.7).
   * Scores each row by the count of distinct query terms it contains.
   */
  ftsFallback(projectPath: string, terms: string[], limit: number, filters?: MetadataFilters): SqliteHit[] {
    // The queue has no commit hash column. Returning a broad hit would violate
    // the requested filter, so fail closed when that metadata is unavailable.
    if (filters?.last_commit_hash) return [];
    const cleanTerms = [...new Set(terms.map((t) => t.toLowerCase()).filter((t) => t.length > 1))];
    if (cleanTerms.length === 0) return [];

    // SQLite's built-in LOWER() and LIKE only fold ASCII. For Unicode terms,
    // fetch the already project/schema/metadata-scoped candidates and perform
    // case folding in JS before scoring and applying the result limit.
    const unicodeTerms = cleanTerms.some((term) => /[^\x00-\x7f]/u.test(term));
    const likeClause = unicodeTerms
      ? null
      : cleanTerms.map(() => "(LOWER(q.raw_text) LIKE ? ESCAPE '!' OR LOWER(q.file_path) LIKE ? ESCAPE '!' OR LOWER(q.ast_metadata) LIKE ? ESCAPE '!')").join(' OR ');
    const params: unknown[] = [];
    if (!unicodeTerms) {
      for (const t of cleanTerms) {
        const pattern = `%${escapeLikeLiteral(t)}%`;
        params.push(pattern, pattern, pattern);
      }
    }

    const predicates = [
      'q.project_path = ?',
      'q.schema_version = ?',
      "COALESCE(q.embedding_status, '') NOT IN ('stale', 'superseded')",
    ];
    if (likeClause) predicates.push(`(${likeClause})`);
    const queryParams: unknown[] = [projectPath, SCHEMA_VERSION, ...params];
    if (filters?.language) {
      predicates.push("json_extract(CASE WHEN json_valid(q.ast_metadata) THEN q.ast_metadata ELSE '{}' END, '$.language') = ?");
      queryParams.push(filters.language);
    }
    if (filters?.file_extensions?.length) {
      predicates.push(`(${filters.file_extensions.map(() => "q.file_path LIKE ? ESCAPE '!'").join(' OR ')})`);
      for (const ext of filters.file_extensions) {
        const clean = ext.startsWith('.') ? ext : `.${ext}`;
        queryParams.push(`%${escapeLikeLiteral(clean)}`);
      }
    }
    if (filters?.path_prefix) {
      predicates.push("q.file_path LIKE ? ESCAPE '!'");
      queryParams.push(`${escapeLikeLiteral(filters.path_prefix)}%`);
    }
    if (filters?.updated_after) {
      const ns = isoToEpochNs(filters.updated_after);
      if (ns !== null) {
        predicates.push('fp.mtime_ns >= ?');
        queryParams.push(ns);
      }
    }
    if (filters?.function_name) {
      predicates.push("json_extract(CASE WHEN json_valid(q.ast_metadata) THEN q.ast_metadata ELSE '{}' END, '$.function_name') = ?");
      queryParams.push(filters.function_name);
    }
    if (filters?.class_name) {
      predicates.push("json_extract(CASE WHEN json_valid(q.ast_metadata) THEN q.ast_metadata ELSE '{}' END, '$.class_name') = ?");
      queryParams.push(filters.class_name);
    }
    let rows = this.db
      .prepare(
        `SELECT q.*, fp.mtime_ns AS mtime_ns FROM chunks_queue q
         LEFT JOIN file_fingerprints fp
           ON fp.project_path = q.project_path AND fp.file_path = q.file_path AND fp.schema_version = q.schema_version
         WHERE ${predicates.join(' AND ')}`
      )
      .all(...queryParams) as QueueRow[];
    if (filters?.tags?.length) {
      const wanted = new Set(filters.tags);
      rows = rows.filter((row) => queueRowTags(row).some((tag) => wanted.has(tag)));
    }
    if (unicodeTerms) {
      rows = rows.filter((row) => {
        const searchable = [row.raw_text, row.file_path, row.ast_metadata]
          .filter((value): value is string => Boolean(value))
          .map((value) => value.toLowerCase());
        return cleanTerms.some((term) => searchable.some((value) => value.includes(term)));
      });
    }

    const hits = rows.map((r) => {
      const chunk = queueRowToChunk(r);
      const hay = (chunk.text ?? '').toLowerCase();
      const path = (chunk.file_path ?? '').toLowerCase();
      const func = (chunk.function_name ?? '').toLowerCase();
      const cls = (chunk.class_name ?? '').toLowerCase();

      let score = 0;
      for (const t of cleanTerms) {
        let weight = 0;
        if (hay.includes(t)) weight += 1;
        if (path.includes(t)) weight += 5;
        if (func.includes(t) || cls.includes(t)) weight += 3;

        const isExactIdentifier = func === t || cls === t;
        const escapedT = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const isExactPath = path.endsWith(`/${t}`) || path === t || new RegExp(`/${escapedT}\\.[a-z0-9]+$`).test(path);
        if (isExactIdentifier) weight += 10;
        if (isExactPath) weight += 10;

        score += weight;
      }

      return { row: chunk, rawScore: score };
    });

    hits.sort((a, b) => b.rawScore - a.rawScore || (b.row.indexed_at ?? 0) - (a.row.indexed_at ?? 0));
    return hits.slice(0, limit);
  }

  /** Fetch a single chunk from the queue by id (get_chunk fallback). */
  getChunkById(projectPath: string, chunkId: string): ChunkRow | null {
    const r = this.getStmt('getChunkById',
        `SELECT * FROM chunks_queue WHERE project_path = ? AND chunk_id = ? AND schema_version = ?
         AND COALESCE(embedding_status, '') NOT IN ('stale', 'superseded')`,
      )
      .get(projectPath, chunkId, SCHEMA_VERSION) as QueueRow | undefined;
    return r ? queueRowToChunk(r) : null;
  }

  /** All queue chunks for a file ordered by start_line (neighbor fallback). */
  chunksForFile(projectPath: string, filePath: string): ChunkRow[] {
    const rows = this.getStmt('chunksForFile',
        `SELECT * FROM chunks_queue
         WHERE project_path = ? AND file_path = ? AND schema_version = ?
           AND COALESCE(embedding_status, '') NOT IN ('stale', 'superseded')
         ORDER BY start_line ASC`,
      )
      .all(projectPath, filePath, SCHEMA_VERSION) as QueueRow[];
    return rows.map(queueRowToChunk);
  }

  /** Recency mtime for a file from file_fingerprints (Spec 08.2 §3 recency). */
  mtimeForFile(projectPath: string, filePath: string): number | null {
    const r = this.getStmt('mtimeForFile',
        `SELECT mtime_ns FROM file_fingerprints WHERE project_path = ? AND file_path = ?`,
      )
      .get(projectPath, filePath) as { mtime_ns: number | null } | undefined;
    return r?.mtime_ns ?? null;
  }

  /**
   * The backend/model that produced this project's vectors, written by the
   * indexer into `index_meta`.
   *
   * This is how the query side learns which encoder to use: the index declares
   * it, rather than the searcher guessing from its own configuration. Returns
   * null when the table is absent (index written by a pre-`index_meta` indexer)
   * or holds no row for the project.
   */
  indexProvenance(projectPath: string): IndexProvenanceRow | null {
    try {
      const row = this.getStmt('indexProvenance',
          `SELECT embed_backend, embed_model, vector_dim FROM index_meta WHERE project_path = ?`,
        )
        .get(projectPath) as IndexProvenanceRow | undefined;
      return row ?? null;
    } catch {
      // No index_meta table — older index. Caller infers from the vector dimension.
      return null;
    }
  }

  /** Aggregate index statistics for index_status / doctor_index / health_check. */
  stats(projectPath: string): IndexStatsSnapshot {
    const statsRow = this.getStmt('stats_index', 'SELECT vector_count, last_ivf_rebuild_at FROM index_stats WHERE project_path = ?')
      .get(projectPath) as { vector_count: number; last_ivf_rebuild_at: number } | undefined;

    const files = this.getStmt('stats_files', 'SELECT COUNT(*) AS n, MAX(last_indexed_at) AS last FROM file_fingerprints WHERE project_path = ?')
      .get(projectPath) as { n: number; last: number | null };

    const chunks = this.getStmt('stats_chunks', `
      SELECT
        SUM(CASE WHEN embedding_status = 'pending' THEN 1 ELSE 0 END) as pending,
        SUM(CASE WHEN embedding_status = 'embedded' THEN 1 ELSE 0 END) as embedded
      FROM chunks_queue
      WHERE project_path = ? AND schema_version = ?
        AND COALESCE(embedding_status, '') NOT IN ('stale', 'superseded')
    `).get(projectPath, SCHEMA_VERSION) as { pending: number | null; embedded: number | null } | undefined;

    return {
      vector_count:        statsRow?.vector_count ?? 0,
      last_ivf_rebuild_at: statsRow?.last_ivf_rebuild_at ?? 0,
      indexed_files:       files.n ?? 0,
      pending_chunks:      chunks?.pending ?? 0,
      embedded_chunks:     chunks?.embedded ?? 0,
      last_indexed_at:     files.last ?? null,
    };
  }

  /**
   * Count chunks for a project that have non-empty raw_text.
   * Used by index_status to report `fts_ready_chunks` — the number of chunks
   * that can serve keyword search (SQLite LIKE or LanceDB FTS) right now,
   * independent of embedding status (Task 3.5 — partial index awareness).
   */
  countChunksWithText(projectPath: string): number {
    const row = this.getStmt('countChunksWithText',
        `SELECT COUNT(*) AS n FROM chunks_queue
         WHERE project_path = ? AND schema_version = ? AND raw_text IS NOT NULL AND raw_text != ''
           AND COALESCE(embedding_status, '') NOT IN ('stale', 'superseded')`,
      )
      .get(projectPath, SCHEMA_VERSION) as { n: number };
    return row.n;
  }

  countAllChunks(projectPath: string): number {
    const row = this.getStmt('countAllChunks', `SELECT COUNT(*) AS n FROM chunks_queue
      WHERE project_path = ? AND schema_version = ? AND COALESCE(embedding_status, '') NOT IN ('stale', 'superseded')`)
      .get(projectPath, SCHEMA_VERSION) as { n: number };
    return row.n;
  }

  distinctSchemaVersions(projectPath: string): string[] {
    const rows = this.getStmt('distinctSchemaVersions',
        `SELECT DISTINCT schema_version FROM chunks_queue
         WHERE project_path = ?`,
      )
      .all(projectPath) as { schema_version: string | null }[];
    return rows.map((r) => r.schema_version ?? 'null');
  }

  getEmbeddedChunkIds(projectPath: string, limit = 500): string[] {
    const rows = this.db
      .prepare(
        `SELECT chunk_id FROM chunks_queue
         WHERE project_path = ? AND schema_version = ? AND embedding_status = 'embedded'
         LIMIT ?`,
      )
      .all(projectPath, SCHEMA_VERSION, limit) as { chunk_id: string }[];
    return rows.map((r) => r.chunk_id);
  }

  getEmbeddingStatusMap(chunkIds: string[]): Map<string, string> {
    if (chunkIds.length === 0) return new Map();
    const placeholders = chunkIds.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT chunk_id, embedding_status FROM chunks_queue WHERE chunk_id IN (${placeholders})`,
      )
      .all(...chunkIds) as { chunk_id: string; embedding_status: string | null }[];
    return new Map(rows.map((r) => [r.chunk_id, r.embedding_status ?? '']));
  }

  findCallers(projectPath: string, symbolName: string, depth = 1): any[] {
    const results: any[] = [];
    const visited = new Set<string>();
    const queue: { nodeId: string | null; name: string; currentDepth: number }[] = [];

    try {
      const roots = this.getStmt('findCallers_roots', `
        SELECT node_id, symbol_name, symbol_path FROM graph_nodes
        WHERE project_path = ? AND (symbol_path = ? OR symbol_name = ?)
      `).all(projectPath, symbolName, symbolName) as { node_id: string; symbol_name: string; symbol_path: string }[];
      const exactPaths = roots.filter((node) => node.symbol_path === symbolName);
      const resolved = exactPaths.length ? exactPaths : roots;
      if (resolved.length) {
        for (const node of resolved) queue.push({ nodeId: node.node_id, name: node.symbol_path, currentDepth: 1 });
      } else {
        // Preserve lookup for edges which explicitly remain unresolved by the indexer.
        queue.push({ nodeId: null, name: symbolName, currentDepth: 1 });
      }
    } catch (err) {
      console.warn('findCallers failed:', err);
      return results;
    }

    while (queue.length > 0) {
      const { nodeId, name, currentDepth } = queue.shift()!;
      const visitKey = nodeId ?? `unresolved:${name}`;
      if (visited.has(visitKey) || currentDepth > depth) continue;
      visited.add(visitKey);

      try {
        const targetPredicate = nodeId ? 'ge.target_node_id = ?' : 'ge.target_node_id IS NULL AND ge.target_node_name = ?';
        const rows = this.getStmt(`findCallers_${nodeId ? 'resolved' : 'unresolved'}`,
          `SELECT ge.*, gn.node_id AS resolved_source_node_id, gn.symbol_name as source_name,
                  gn.symbol_type as source_type, gn.symbol_path as source_path, gn.file_path
           FROM graph_edges ge
           JOIN graph_nodes gn ON ge.project_path = gn.project_path AND ge.source_node_id = gn.node_id
           WHERE ge.project_path = ? AND ge.relationship_type = 'calls' AND ${targetPredicate}`
        ).all(projectPath, nodeId ?? name) as any[];

        for (const row of rows) {
          results.push({
            source_symbol: row.source_path,
            source_type: row.source_type,
            file_path: row.file_path,
            target_symbol: name,
            relationship_type: row.relationship_type,
            depth: currentDepth,
          });
          if (currentDepth < depth) {
            queue.push({ nodeId: row.resolved_source_node_id, name: row.source_path, currentDepth: currentDepth + 1 });
          }
        }
      } catch (err) {
        // Fallback if table doesn't exist yet
        console.warn('findCallers failed:', err);
        break;
      }
    }
    return results;
  }

  findCallees(projectPath: string, symbolPath: string, depth = 1): any[] {
    const results: any[] = [];
    const visited = new Set<string>();

    try {
      // Prefer a qualified path. A short name is safe only when it identifies one node.
      const exactRoots = this.getStmt('findCallees_root_path', `SELECT node_id, symbol_name, symbol_path FROM graph_nodes WHERE project_path = ? AND symbol_path = ?`)
        .all(projectPath, symbolPath) as { node_id: string; symbol_name: string; symbol_path: string }[];
      const namedRoots = exactRoots.length ? exactRoots : this.getStmt('findCallees_root_name', `SELECT node_id, symbol_name, symbol_path FROM graph_nodes WHERE project_path = ? AND symbol_name = ?`)
        .all(projectPath, symbolPath) as { node_id: string; symbol_name: string; symbol_path: string }[];
      if (namedRoots.length !== 1) return [];
      const rootNode = namedRoots[0]!;

      const queue: { nodeId: string; name: string; currentDepth: number }[] = [
        { nodeId: rootNode.node_id, name: rootNode.symbol_path, currentDepth: 1 }
      ];

      while (queue.length > 0) {
        const { nodeId, name, currentDepth } = queue.shift()!;
        if (visited.has(nodeId) || currentDepth > depth) continue;
        visited.add(nodeId);

        const rows = this.getStmt('findCallees_edges',
            `SELECT ge.*, gn.symbol_path as target_path, gn.symbol_type as target_type, gn.file_path as target_file_path
             FROM graph_edges ge
             LEFT JOIN graph_nodes gn ON ge.project_path = gn.project_path AND ge.target_node_id = gn.node_id
             WHERE ge.project_path = ? AND ge.source_node_id = ? AND ge.relationship_type = 'calls'`
          )
          .all(projectPath, nodeId) as any[];

        for (const row of rows) {
          results.push({
            source_symbol: name,
            target_symbol: row.target_path || row.target_node_name,
            target_type: row.target_type || 'unresolved',
            file_path: row.target_file_path || 'external',
            relationship_type: row.relationship_type,
            depth: currentDepth,
          });
          if (currentDepth < depth && row.target_node_id) {
            queue.push({
              nodeId: row.target_node_id,
              name: row.target_path || row.target_node_name,
              currentDepth: currentDepth + 1
            });
          }
        }
      }
    } catch (err) {
      console.warn('findCallees failed:', err);
    }
    return results;
  }

  getImportGraph(projectPath: string, filePath?: string): any[] {
    try {
      let query = `
        SELECT gn.file_path as source_file, ge.target_node_name as imported_module
        FROM graph_edges ge
        JOIN graph_nodes gn ON ge.project_path = gn.project_path AND ge.source_node_id = gn.node_id
        WHERE ge.project_path = ? AND ge.relationship_type = 'imports'
      `;
      const params: any[] = [projectPath];
      if (filePath) {
        query += ` AND gn.file_path = ?`;
        params.push(filePath);
      }
      return this.getStmt('getImportGraph_' + (filePath ? 'withFile' : 'all'), query).all(...params) as any[];
    } catch (err) {
      console.warn('getImportGraph failed:', err);
      return [];
    }
  }

  tracePath(projectPath: string, sourceSymbol: string, targetSymbol: string): any[] {
    try {
      const queue: { current: string; path: any[] }[] = [];
      const visited = new Set<string>();

      // Resolve source node(s)
      const exactSources = this.getStmt('tracePath_sources_path', `SELECT node_id, symbol_path FROM graph_nodes WHERE project_path = ? AND symbol_path = ?`)
        .all(projectPath, sourceSymbol) as { node_id: string; symbol_path: string }[];
      const sources = exactSources.length
        ? exactSources
        : this.getStmt('tracePath_sources_name', `SELECT node_id, symbol_path FROM graph_nodes WHERE project_path = ? AND symbol_name = ?`)
          .all(projectPath, sourceSymbol) as { node_id: string; symbol_path: string }[];
      if (sources.length !== 1) return [];

      for (const src of sources) {
        queue.push({ current: src.node_id, path: [{ symbol: src.symbol_path, type: 'start' }] });
      }

      while (queue.length > 0) {
        const { current, path: currentPath } = queue.shift()!;
        if (visited.has(current)) continue;
        visited.add(current);

        // Get current symbol name/path
        const nodeInfo = this.getStmt('tracePath_nodeInfo', `SELECT symbol_path, symbol_name FROM graph_nodes WHERE project_path = ? AND node_id = ?`)
          .get(projectPath, current) as { symbol_path: string; symbol_name: string } | undefined;

        if (!nodeInfo) continue;

        if (nodeInfo.symbol_path === targetSymbol || nodeInfo.symbol_name === targetSymbol) {
          return currentPath;
        }

        const outgoing = this.getStmt('tracePath_outgoing',
            `SELECT ge.target_node_id, ge.target_node_name, gn.symbol_path
             FROM graph_edges ge
             LEFT JOIN graph_nodes gn ON ge.project_path = gn.project_path AND ge.target_node_id = gn.node_id
             WHERE ge.project_path = ? AND ge.source_node_id = ? AND ge.relationship_type = 'calls'`
          )
          .all(projectPath, current) as any[];

        for (const edge of outgoing) {
          const nextNode = edge.target_node_id;
          const nextName = edge.symbol_path || edge.target_node_name;
          const newPath = [...currentPath, { symbol: nextName, edge_target_id: nextNode }];

          if (nextName === targetSymbol) {
            return newPath;
          }

          if (nextNode) {
            queue.push({ current: nextNode, path: newPath });
          }
        }
      }
    } catch (err) {
      console.warn('tracePath failed:', err);
    }
    return [];
  }

  /** Guard: prove read-only enforcement (Spec 08.2 §6 Read-Only Enforcement test). */
  assertNoWrite(operation: string): never {
    throw new ReadOnlyViolationError(`SQLite.${operation}`);
  }

  close(): void {
    this.db.close();
  }
}
