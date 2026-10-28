import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeChunkId, computeChunkIdFromText, fragmentOrdinalsForChunks } from '../../src/identity/chunkId.js';
import { ChunkerDispatcher } from '../../src/indexer/chunking/ChunkerDispatcher.js';
import { SCHEMA_VERSION } from '../../src/constants.js';
import { openDb } from '../../src/storage/sqlite.js';
import { FingerprintsRepo } from '../../src/storage/repositories/FingerprintsRepo.js';
import { IndexRunsRepo } from '../../src/storage/repositories/IndexRunsRepo.js';

let projectDir: string;
let dataRoot: string;
let previousDataRoot: string | undefined;

beforeEach(() => {
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-fragment-project-'));
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-fragment-data-'));
  previousDataRoot = process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
  process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = dataRoot;
});

afterEach(() => {
  if (previousDataRoot === undefined) delete process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'];
  else process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = previousDataRoot;
  fs.rmSync(projectDir, { recursive: true, force: true });
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

describe('fragment chunk IDs', () => {
  it('leaves ordinary IDs unchanged and adds a sortable prefix for fragment groups', () => {
    const rawText = 'same text';
    const contentHash = crypto.createHash('sha256').update(rawText).digest('hex');
    const normal = computeChunkId({
      project_path: '/project', file_path: '/project/a.ts', start_line: 1, end_line: 1,
      content_hash: contentHash,
    });
    const expectedNormal = crypto.createHash('sha256')
      .update(`/project|/project/a.ts|1|1|${contentHash.slice(0, 16)}`, 'utf8')
      .digest('hex');
    expect(normal).toBe(expectedNormal);

    const ids = [0, 1, 2].map((fragment_ordinal) => computeChunkIdFromText({
      project_path: '/project', file_path: '/project/a.ts', start_line: 1, end_line: 1,
      raw_text: rawText, fragment_ordinal,
    }).chunk_id);
    expect(new Set(ids).size).toBe(3);
    expect([...ids].sort()).toEqual(ids);
    expect(ids.map((id) => id.slice(0, 13))).toEqual([
      'f000000000000', 'f000000000001', 'f000000000002',
    ]);
  });

  it('assigns ordinals only to repeated line ranges in emitted order', () => {
    expect(fragmentOrdinalsForChunks([
      { start_line: 1, end_line: 1 },
      { start_line: 1, end_line: 1 },
      { start_line: 2, end_line: 2 },
      { start_line: 1, end_line: 1 },
    ])).toEqual([0, 1, undefined, 2]);
  });

  it('rejects invalid or unsafe fragment ordinals', () => {
    const base = { project_path: '/p', file_path: '/p/a', start_line: 1, end_line: 1, content_hash: 'hash' };
    for (const fragment_ordinal of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, 0x1_0000_0000_0000]) {
      expect(() => computeChunkId({ ...base, fragment_ordinal })).toThrow(RangeError);
    }
  });
});

describe('ChunkerDispatcher same-line fragments', () => {
  it.each(['.ts', '.txt'])('preserves all source text and stable IDs for %s files', async (extension) => {
    const filePath = path.join(projectDir, `long${extension}`);
    const source = 'x'.repeat(9000);
    fs.writeFileSync(filePath, source);
    const db = openDb(projectDir);
    try {
      const fingerprints = new FingerprintsRepo(db);
      fingerprints.upsert({
        project_path: projectDir,
        file_path: filePath,
        content_hash_sha256: 'test-content-hash',
        status: 'pending_parse',
        schema_version: SCHEMA_VERSION,
      });
      const runs = new IndexRunsRepo(db);
      runs.create({ run_id: 'fragment-run-1', project_path: projectDir, status: 'running', started_at: Date.now() });

      await new ChunkerDispatcher(db, projectDir).dispatch('fragment-run-1', 1);
      const firstRows = db.prepare(
        'SELECT chunk_id, raw_text, start_line, end_line FROM chunks_queue WHERE project_path = ? AND file_path = ? ORDER BY chunk_id',
      ).all(projectDir, filePath) as { chunk_id: string; raw_text: string; start_line: number; end_line: number }[];

      expect(firstRows.map((row) => row.raw_text.length)).toEqual([4000, 4000, 1000]);
      expect(firstRows.map((row) => row.raw_text).join('')).toBe(source);
      expect(firstRows.every((row) => row.start_line === 1 && row.end_line === 1)).toBe(true);
      expect(new Set(firstRows.map((row) => row.chunk_id)).size).toBe(3);

      fingerprints.updateStatus(projectDir, filePath, 'pending_parse');
      runs.create({ run_id: 'fragment-run-2', project_path: projectDir, status: 'running', started_at: Date.now() });
      await new ChunkerDispatcher(db, projectDir).dispatch('fragment-run-2', 1);

      const secondRows = db.prepare(
        'SELECT chunk_id, raw_text FROM chunks_queue WHERE project_path = ? AND file_path = ? ORDER BY chunk_id',
      ).all(projectDir, filePath) as { chunk_id: string; raw_text: string }[];
      expect(secondRows.map((row) => row.chunk_id)).toEqual(firstRows.map((row) => row.chunk_id));
      expect(secondRows.map((row) => row.raw_text).join('')).toBe(source);
    } finally {
      db.close();
    }
  });
});
