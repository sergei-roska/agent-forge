import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { AstChunker } from './AstChunker.js';
import { SemanticChunker, stripMarkup } from './SemanticChunker.js';
import { parseDocument } from './DocumentParser.js';
import { FingerprintsRepo } from '../../storage/repositories/FingerprintsRepo.js';
import { ChunksQueueRepo } from '../../storage/repositories/ChunksQueueRepo.js';
import { IndexRunsRepo } from '../../storage/repositories/IndexRunsRepo.js';
import { computeChunkIdFromText, fragmentOrdinalsForChunks } from '../../identity/chunkId.js';
import { ErrorCode } from '../../errors/codes.js';
import { SCHEMA_VERSION, DEFAULT_MAX_CHUNK_CHARS, MAX_PARSE_RETRIES } from '../../constants.js';
import { GraphRepo } from '../../storage/repositories/GraphRepo.js';
import { GraphExtractor } from './GraphExtractor.js';

// ── Extension routing table (spec §2.2.3) ────────────────────────────────────

const AST_EXTENSIONS = new Set([
  'ts', 'tsx', 'mts', 'cts',
  'js', 'jsx', 'mjs', 'cjs',
  'py', 'go', 'rs', 'java', 'cpp', 'cc', 'cxx', 'hpp', 'c', 'h',
  'php', 'module', 'install', 'theme', 'inc',
]);

const SEMANTIC_EXTENSIONS = new Set([
  'md', 'txt', 'rst', 'markdown',
]);

const MARKUP_EXTENSIONS = new Set([
  'html', 'htm', 'xml', 'svg',
]);

const DOCUMENT_EXTENSIONS = new Set([
  'pdf', 'docx',
]);

type ChunkerType = 'ast' | 'semantic' | 'markup' | 'document' | 'skip';

function routeExtension(ext: string): ChunkerType {
  if (AST_EXTENSIONS.has(ext))      return 'ast';
  if (SEMANTIC_EXTENSIONS.has(ext)) return 'semantic';
  if (MARKUP_EXTENSIONS.has(ext))   return 'markup';
  if (DOCUMENT_EXTENSIONS.has(ext)) return 'document';
  return 'skip';
}

// ── Priority helpers ──────────────────────────────────────────────────────────

const MS_24H = 24 * 60 * 60 * 1000;

function computePriority(runPriority: number, mtimeNs: number | bigint): number {
  if (runPriority === 3) return 3; // user_focus overrides everything
  const mtimeMs = Number(mtimeNs) / 1_000_000;
  if (Date.now() - mtimeMs < MS_24H) return 2; // recent
  return runPriority; // background (1)
}

// ── Dispatcher ────────────────────────────────────────────────────────────────

export interface DispatchStats {
  files_processed: number;
  files_skipped: number;
  files_errored: number;
  chunks_created: number;
  warnings: string[];
}

export class ChunkerDispatcher {
  private readonly fps: FingerprintsRepo;
  private readonly chunksRepo: ChunksQueueRepo;
  private readonly runsRepo: IndexRunsRepo;
  private readonly graphRepo: GraphRepo;
  private readonly graphExtractor: GraphExtractor;
  private readonly ast: AstChunker;
  private readonly semantic: SemanticChunker;

  constructor(
    private readonly db: Database.Database,
    private readonly projectPath: string,
  ) {
    this.fps = new FingerprintsRepo(db);
    this.chunksRepo = new ChunksQueueRepo(db);
    this.runsRepo = new IndexRunsRepo(db);
    this.graphRepo = new GraphRepo(db);
    this.graphExtractor = new GraphExtractor(projectPath);
    this.ast = new AstChunker();
    this.semantic = new SemanticChunker();
  }

  async dispatch(runId: string, runPriority: number, assertLease?: () => void): Promise<DispatchStats> {
    let leaseFailure: unknown;
    const fence = () => {
      if (!assertLease) return;
      try {
        assertLease();
      } catch (err) {
        leaseFailure = err;
        throw err;
      }
    };
    fence();
    const pending = this.fps.getPendingParse(this.projectPath);
    const stats: DispatchStats = {
      files_processed: 0,
      files_skipped: 0,
      files_errored: 0,
      chunks_created: 0,
      warnings: [],
    };

    for (const fp of pending) {
      fence();
      if (fp.retry_count !== undefined && fp.retry_count >= MAX_PARSE_RETRIES) {
        stats.files_skipped++;
        continue;
      }

      try {
        const count = await this.processFile(fp.file_path, fp.mtime_ns ?? 0, runPriority, fence);
        fence();
        this.fps.updateStatus(this.projectPath, fp.file_path, 'parsed');
        stats.files_processed++;
        stats.chunks_created += count;
      } catch (err) {
        if (leaseFailure !== undefined) throw leaseFailure;
        fence();
        this.fps.incrementRetry(this.projectPath, fp.file_path);
        const msg = `[${ErrorCode.PHASE1_PARSE_ERROR}] ${fp.file_path}: ${err instanceof Error ? err.message : String(err)}`;
        stats.warnings.push(msg);
        stats.files_errored++;

        // Re-read retry_count after increment
        const updated = this.fps.getByPath(this.projectPath, fp.file_path);
        if ((updated?.retry_count ?? 0) >= MAX_PARSE_RETRIES) {
          fence();
          this.fps.updateStatus(this.projectPath, fp.file_path, 'parse_error');
        }
      }

      // Checkpoint progress to index_runs periodically
      if ((stats.files_processed + stats.files_errored) % 50 === 0) {
        fence();
        this.runsRepo.update(runId, {
          files_parsed: stats.files_processed,
          chunks_created: stats.chunks_created,
          updated_at: Date.now(),
        });
      }
    }

    // Final checkpoint
    fence();
    this.runsRepo.update(runId, {
      files_parsed: stats.files_processed,
      chunks_created: stats.chunks_created,
      warnings: JSON.stringify(stats.warnings),
      updated_at: Date.now(),
    });

    // Resolve unresolved graph edge targets at the end of Phase 1
    fence();
    try {
      this.graphRepo.resolveEdges(this.projectPath);
    } catch (resolveErr) {
      console.warn(`[GraphRepo] Failed to resolve edges:`, resolveErr);
    }

    return stats;
  }

  private async processFile(
    filePath: string,
    mtimeNs: number | bigint,
    runPriority: number,
    assertLease: () => void,
  ): Promise<number> {
    assertLease();
    const ext = path.extname(filePath).slice(1).toLowerCase();
    const route = routeExtension(ext);

    if (route === 'skip') return 0;

    const priority = computePriority(runPriority, mtimeNs);
    const now = Date.now();

    if (route === 'ast') {
      let content = '';
      try {
        content = fs.readFileSync(filePath, 'utf8');
      } catch (err) {
        throw new Error(`Failed to read file: ${err}`);
      }
      const rawChunks = this.ast.chunkContent(content, ext);
      const fragmentOrdinals = fragmentOrdinalsForChunks(rawChunks);
      const rows = rawChunks.map((c, index) => {
        const fragmentOrdinal = fragmentOrdinals[index];
        const { chunk_id, content_hash } = computeChunkIdFromText({
          project_path: this.projectPath,
          file_path: filePath,
          start_line: c.start_line,
          end_line: c.end_line,
          raw_text: c.raw_text,
          ...(fragmentOrdinal === undefined ? {} : { fragment_ordinal: fragmentOrdinal }),
        });
        return {
          chunk_id,
          project_path: this.projectPath,
          file_path: filePath,
          start_line: c.start_line,
          end_line: c.end_line,
          raw_text: c.raw_text.slice(0, DEFAULT_MAX_CHUNK_CHARS),
          content_hash,
          ast_metadata: JSON.stringify(c.ast_metadata),
          embedding_status: 'pending' as const,
          priority,
          created_at: now,
          updated_at: now,
          schema_version: SCHEMA_VERSION,
        };
      });
      // Extract the replacement before any graph mutation. A failed parser or
      // extractor leaves the last successful graph intact.
      const chunkInfos = rows.map(r => ({
        chunk_id: r.chunk_id,
        start_line: r.start_line,
        end_line: r.end_line
      }));
      const graph = this.graphExtractor.extract(filePath, content, chunkInfos);

      assertLease();
      this.chunksRepo.insertBatch(rows);
      assertLease();
      this.graphRepo.replaceFileGraph(this.projectPath, filePath, graph.nodes, graph.edges);

      return rows.length;
    }

    // Semantic / markup / document → read text, then chunk
    let text: string;

    if (route === 'document') {
      const extracted = await parseDocument(filePath);
      assertLease();
      if (!extracted) return 0;
      text = extracted;
    } else {
      text = fs.readFileSync(filePath, 'utf8');
      if (route === 'markup') text = stripMarkup(text);
    }

    const textChunks = this.semantic.chunk(text);
    const fragmentOrdinals = fragmentOrdinalsForChunks(textChunks);
    const rows = textChunks.map((c, index) => {
      const fragmentOrdinal = fragmentOrdinals[index];
      const { chunk_id, content_hash } = computeChunkIdFromText({
        project_path: this.projectPath,
        file_path: filePath,
        start_line: c.start_line,
        end_line: c.end_line,
        raw_text: c.raw_text,
        ...(fragmentOrdinal === undefined ? {} : { fragment_ordinal: fragmentOrdinal }),
      });
      return {
        chunk_id,
        project_path: this.projectPath,
        file_path: filePath,
        start_line: c.start_line,
        end_line: c.end_line,
        raw_text: c.raw_text.slice(0, DEFAULT_MAX_CHUNK_CHARS),
        content_hash,
        ast_metadata: JSON.stringify({ language: ext, node_type: 'text_block' }),
        embedding_status: 'pending' as const,
        priority,
        created_at: now,
        updated_at: now,
        schema_version: SCHEMA_VERSION,
      };
    });
    assertLease();
    this.chunksRepo.insertBatch(rows);
    return rows.length;
  }
}
