import * as lancedb from '@lancedb/lancedb';
import {
  Schema,
  Field,
  Utf8,
  Int32,
  Int64,
  Float32,
  FixedSizeList,
  List,
} from 'apache-arrow';
import fs from 'node:fs';
import { SCHEMA_VERSION } from '../constants.js';
import { lanceDbDir } from '@agent-forge/local-memory-shared';
import { IndexerError, ErrorCode } from '../errors/codes.js';

/**
 * Last-resort vector dimension, matching the default OpenRouter backend.
 * Always resolved at runtime via probeVectorDim() before the first LanceDB write,
 * so this only applies to a bare openChunksTable() call.
 * Override with env var VECTOR_DIM if needed.
 */
export const DEFAULT_VECTOR_DIM = Number(process.env['VECTOR_DIM'] ?? 4096);

export const CHUNKS_TABLE = 'chunks';

export function buildChunksSchema(vectorDim: number): Schema {
  return new Schema([
    new Field('chunk_id',         new Utf8(),  false),
    new Field('project_path',     new Utf8(),  false),
    new Field('file_path',        new Utf8(),  false),
    new Field('start_line',       new Int32(), true),
    new Field('end_line',         new Int32(), true),
    new Field('text',             new Utf8(),  true),
    new Field('raw_text',         new Utf8(),  true),
    new Field('vector',           new FixedSizeList(vectorDim, new Field('item', new Float32(), true)), true),
    new Field('language',         new Utf8(),  true),
    new Field('node_type',        new Utf8(),  true),
    new Field('class_name',       new Utf8(),  true),
    new Field('function_name',    new Utf8(),  true),
    new Field('symbol_path',      new Utf8(),  true),
    new Field('content_hash',     new Utf8(),  true),
    new Field('mtime_ns',         new Int64(), true),
    new Field('last_commit_hash', new Utf8(),  true),
    new Field('tags',             new List(new Field('item', new Utf8(), true)), true),
    new Field('summary',          new Utf8(),  true),
    new Field('schema_version',   new Utf8(),  false),
    new Field('indexed_at',       new Int64(), true),
  ]);
}

/** Open (or create) the `chunks` LanceDB table with the given vector dimension. */
export async function openChunksTable(
  projectPath: string,
  vectorDim: number = DEFAULT_VECTOR_DIM,
  assertLease?: () => void,
): Promise<lancedb.Table> {
  const dir = lanceDbDir(projectPath);
  assertLease?.();
  fs.mkdirSync(dir, { recursive: true });

  const conn = await lancedb.connect(dir);
  assertLease?.();
  const tableNames = await conn.tableNames();
  assertLease?.();

  if (tableNames.includes(CHUNKS_TABLE)) {
    const tbl = await conn.openTable(CHUNKS_TABLE);
    assertLease?.();
    const actualDim = await readVectorDimension(tbl);
    assertLease?.();
    if (actualDim === undefined || actualDim !== vectorDim) {
      throw new IndexerError(
        ErrorCode.SCHEMA_MISMATCH,
        `LanceDB vector dimension ${actualDim} does not match requested dimension ${vectorDim}.`,
        { actual_vector_dim: actualDim, requested_vector_dim: vectorDim },
      );
    }
    await guardSchemaVersion(tbl, projectPath);
    assertLease?.();
    return tbl;
  }

  assertLease?.();
  const table = await conn.createEmptyTable(CHUNKS_TABLE, buildChunksSchema(vectorDim), { existOk: true });
  assertLease?.();
  return table;
}

/** Open an existing chunks table without creating storage or checking row versions. */
export async function openExistingChunksTable(projectPath: string): Promise<lancedb.Table | null> {
  const dir = lanceDbDir(projectPath);
  if (!fs.existsSync(dir)) return null;
  const conn = await lancedb.connect(dir);
  const tableNames = await conn.tableNames();
  return tableNames.includes(CHUNKS_TABLE) ? await conn.openTable(CHUNKS_TABLE) : null;
}

async function readVectorDimension(tbl: lancedb.Table): Promise<number | undefined> {
  const schema = await tbl.schema();
  const vectorField = schema.fields.find((f) => f.name === 'vector');
  const listSize = (vectorField?.type as { listSize?: number } | undefined)?.listSize;
  return typeof listSize === 'number' ? listSize : undefined;
}

export interface ExistingChunksTableInfo {
  /** Vector dimension the table was created with — fixed for the table's lifetime. */
  vectorDim: number | undefined;
  rowCount: number;
}

/**
 * Inspects an existing `chunks` table without creating one.
 *
 * The vector dimension is baked into the Arrow schema at creation time, so it is
 * the one reliable provenance signal for indexes written before `index_meta`
 * existed. Returns undefined dim / zero rows when there is no table yet.
 */
export async function readExistingChunksTable(
  projectPath: string,
): Promise<ExistingChunksTableInfo> {
  const dir = lanceDbDir(projectPath);
  if (!fs.existsSync(dir)) return { vectorDim: undefined, rowCount: 0 };

  try {
    const conn = await lancedb.connect(dir);
    const tableNames = await conn.tableNames();
    if (!tableNames.includes(CHUNKS_TABLE)) return { vectorDim: undefined, rowCount: 0 };

    const tbl      = await conn.openTable(CHUNKS_TABLE);
    const schema   = await tbl.schema();
    const rowCount = await tbl.countRows();

    const vectorField = schema.fields.find((f) => f.name === 'vector');
    const listSize    = (vectorField?.type as { listSize?: number } | undefined)?.listSize;

    return { vectorDim: typeof listSize === 'number' ? listSize : undefined, rowCount };
  } catch {
    // An unreadable table must not block the caller's own error reporting.
    return { vectorDim: undefined, rowCount: 0 };
  }
}

/**
 * Lightweight pre-write schema guard for use before every write batch.
 * Checks that the SCHEMA_VERSION constant in the batch matches the indexer's current version.
 * This catches the case where a new indexer version starts writing into an old-schema table.
 * Full table scan is avoided — the check is a constant comparison only.
 *
 * Call this before every LanceDB upsert batch (spec §5.2 "schema guard before every write batch").
 */
export function assertSchemaVersion(recordSchemaVersion: string): void {
  if (recordSchemaVersion !== SCHEMA_VERSION) {
    throw new IndexerError(
      ErrorCode.SCHEMA_MISMATCH,
      `Batch schema_version '${recordSchemaVersion}' does not match indexer SCHEMA_VERSION '${SCHEMA_VERSION}'. ` +
        'All writes blocked. Run delete_project_index then start_indexing with force=true.',
      { batch_version: recordSchemaVersion, required_version: SCHEMA_VERSION },
    );
  }
}

async function guardSchemaVersion(tbl: lancedb.Table, projectPath: string): Promise<void> {
  const count = await tbl.countRows();
  if (count === 0) return;

  const safePath = projectPath.replace(/'/g, "''");
  const rows = await tbl
    .query()
    .select(['schema_version'])
    .where(`project_path = '${safePath}'`)
    .limit(100)
    .toArray();

  const versions = [...new Set(rows.map((r) => String(r['schema_version'])))];
  const stale = versions.filter((v) => v !== SCHEMA_VERSION);

  if (stale.length > 0) {
    throw new IndexerError(
      ErrorCode.SCHEMA_MISMATCH,
      `LanceDB table contains records with schema_version=${JSON.stringify(stale)} but indexer requires '${SCHEMA_VERSION}'. ` +
        'Run delete_project_index then start_indexing with force=true.',
      { found_versions: stale, required_version: SCHEMA_VERSION },
    );
  }
}
