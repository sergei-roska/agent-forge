import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openDb } from '../../src/storage/sqlite.js';
import { IndexMetaRepo } from '../../src/storage/repositories/IndexMetaRepo.js';
import {
  gateBackendAgainstIndex,
  recordIndexProvenance,
  assertPreflightMatchesIndex,
} from '../../src/indexer/embedding/backendGuard.js';
import {
  resolveEmbedModelFor,
} from '../../src/indexer/embedding/EmbeddingBackendFactory.js';
import { IndexerError, ErrorCode } from '../../src/errors/codes.js';
import { openChunksTable } from '../../src/storage/lancedb.js';

const ENV_KEYS = ['EMBED_MODEL', 'LOCAL_VECTOR_SEARCH_DATA_ROOT'] as const;

describe('backend selection - OpenRouter-only gating', () => {
  let projectDir: string;
  let dataRoot: string;
  let db: Database.Database;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = {};
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    for (const k of ENV_KEYS) delete process.env[k];

    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-guard-proj-'));
    dataRoot   = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-guard-data-'));
    process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] = dataRoot;

    db = openDb(projectDir);
  });

  afterEach(() => {
    try { db.close(); } catch { /* may already be closed */ }
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(dataRoot,   { recursive: true, force: true });
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  // -- Model resolution -------------------------------------------------------

  describe('resolveEmbedModelFor', () => {
    it('falls back to OpenRouter default when EMBED_MODEL is unset', () => {
      expect(resolveEmbedModelFor()).toBe('qwen/qwen3-embedding-8b');
    });

    it('ignores foreign legacy Gemini or Ollama names in EMBED_MODEL', () => {
      process.env['EMBED_MODEL'] = 'gemini-embedding-2';
      expect(resolveEmbedModelFor()).toBe('qwen/qwen3-embedding-8b');
      process.env['EMBED_MODEL'] = 'models/embedding-001';
      expect(resolveEmbedModelFor()).toBe('qwen/qwen3-embedding-8b');
      process.env['EMBED_MODEL'] = 'qwen3-embedding:4b';
      expect(resolveEmbedModelFor()).toBe('qwen/qwen3-embedding-8b');
    });

    it('honours a valid OpenRouter model in EMBED_MODEL', () => {
      process.env['EMBED_MODEL'] = 'custom/embedding-model';
      expect(resolveEmbedModelFor()).toBe('custom/embedding-model');
    });
  });

  // -- Gate: fresh project ----------------------------------------------------

  describe('fresh project with no index', () => {
    it('lets openrouter proceed with kind ok', async () => {
      const outcome = await gateBackendAgainstIndex(db, projectDir);
      expect(outcome.kind).toBe('ok');
      expect(outcome.requested.backend).toBe('openrouter');
      expect(outcome.requested.model).toBe('qwen/qwen3-embedding-8b');
    });
  });

  // -- Gate: existing index ---------------------------------------------------

  describe('existing openrouter index', () => {
    beforeEach(() => {
      recordIndexProvenance(db, projectDir, 'openrouter', 'qwen/qwen3-embedding-8b', 4096);
    });

    it('proceeds without error', async () => {
      const outcome = await gateBackendAgainstIndex(db, projectDir);
      expect(outcome.kind).toBe('ok');
    });
  });

  describe('existing legacy gemini index', () => {
    beforeEach(() => {
      recordIndexProvenance(db, projectDir, 'gemini' as never, 'gemini-embedding-2', 3072);
    });

    it('allows legacy gemini index to proceed for backward compatibility', async () => {
      const outcome = await gateBackendAgainstIndex(db, projectDir);
      expect(outcome.kind).toBe('ok');
    });
  });

  describe('existing ollama index', () => {
    beforeEach(() => {
      recordIndexProvenance(db, projectDir, 'ollama' as never, 'qwen3-embedding:4b', 2560);
    });

    it('rejects an ollama index with BACKEND_INDEX_MISMATCH', async () => {
      await expect(gateBackendAgainstIndex(db, projectDir)).rejects.toMatchObject({
        code: ErrorCode.BACKEND_INDEX_MISMATCH,
      });
    });
  });

  // -- Incremental runs: authoritative post-preflight check -------------------

  describe('assertPreflightMatchesIndex (incremental safety)', () => {
    it('passes when the probed model and dimension match the index', async () => {
      recordIndexProvenance(db, projectDir, 'openrouter', 'qwen/qwen3-embedding-8b', 4096);
      await expect(
        assertPreflightMatchesIndex(db, projectDir, {
          backend: 'openrouter', model: 'qwen/qwen3-embedding-8b', vectorDim: 4096,
        }),
      ).resolves.toBeUndefined();
    });

    it('rejects a dimension change within openrouter', async () => {
      recordIndexProvenance(db, projectDir, 'openrouter', 'qwen/qwen3-embedding-8b', 4096);
      await expect(
        assertPreflightMatchesIndex(db, projectDir, {
          backend: 'openrouter', model: 'qwen/qwen3-embedding-8b', vectorDim: 2048,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.BACKEND_INDEX_MISMATCH });
    });

    it('rejects a model change', async () => {
      recordIndexProvenance(db, projectDir, 'openrouter', 'qwen/qwen3-embedding-8b', 4096);
      await expect(
        assertPreflightMatchesIndex(db, projectDir, {
          backend: 'openrouter', model: 'other/model', vectorDim: 4096,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.BACKEND_INDEX_MISMATCH });
    });

    it('allows anything on a project with no recorded index', async () => {
      await expect(
        assertPreflightMatchesIndex(db, projectDir, {
          backend: 'openrouter', model: 'qwen/qwen3-embedding-8b', vectorDim: 4096,
        }),
      ).resolves.toBeUndefined();
    });

    it('checks the physical table dimension independently of conflicting metadata', async () => {
      await openChunksTable(projectDir, 3072);
      recordIndexProvenance(db, projectDir, 'openrouter', 'qwen/qwen3-embedding-8b', 4096);
      await expect(
        assertPreflightMatchesIndex(db, projectDir, {
          backend: 'openrouter', model: 'qwen/qwen3-embedding-8b', vectorDim: 4096,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.BACKEND_INDEX_MISMATCH });
    });
  });

  // -- Provenance record ------------------------------------------------------

  describe('recordIndexProvenance', () => {
    it('stores backend, model and dimension for the project', () => {
      recordIndexProvenance(db, projectDir, 'openrouter', 'qwen/qwen3-embedding-8b', 4096);
      const meta = new IndexMetaRepo(db).get(projectDir);
      expect(meta).toMatchObject({
        embed_backend: 'openrouter',
        embed_model:   'qwen/qwen3-embedding-8b',
        vector_dim:    4096,
      });
    });

    it('is idempotent and keeps created_at while bumping updated_at', () => {
      recordIndexProvenance(db, projectDir, 'openrouter', 'qwen/qwen3-embedding-8b', 4096);
      const first = new IndexMetaRepo(db).get(projectDir)!;
      recordIndexProvenance(db, projectDir, 'openrouter', 'qwen/qwen3-embedding-8b', 4096);
      const second = new IndexMetaRepo(db).get(projectDir)!;
      expect(second.created_at).toBe(first.created_at);
      expect(second.updated_at).toBeGreaterThanOrEqual(first.updated_at);
    });
  });
});
