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
  resolveBackendChoice,
  resolveEmbedModelFor,
} from '../../src/indexer/embedding/EmbeddingBackendFactory.js';
import { IndexerError, ErrorCode } from '../../src/errors/codes.js';

const ENV_KEYS = ['EMBED_BACKEND', 'EMBED_PROVIDER', 'EMBED_MODEL', 'LOCAL_VECTOR_SEARCH_DATA_ROOT'] as const;

describe('backend selection — no silent fallback', () => {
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

  // ── Backend resolution ─────────────────────────────────────────────────────

  describe('resolveBackendChoice', () => {
    it('defaults to gemini when nothing is specified', () => {
      expect(resolveBackendChoice(undefined)).toBe('gemini');
    });

    it('treats the deprecated "auto" as gemini, never as a fallback chain', () => {
      expect(resolveBackendChoice('auto')).toBe('gemini');
    });

    it('honours an explicit backend', () => {
      expect(resolveBackendChoice('ollama')).toBe('ollama');
      expect(resolveBackendChoice('gemini')).toBe('gemini');
    });

    it('ignores EMBED_BACKEND — the backend has one source of truth, the call argument', () => {
      process.env['EMBED_BACKEND'] = 'ollama';
      process.env['EMBED_PROVIDER'] = 'ollama';
      expect(resolveBackendChoice(undefined)).toBe('gemini');
      expect(resolveBackendChoice('auto')).toBe('gemini');
    });
  });

  describe('resolveEmbedModelFor', () => {
    it('never labels a Gemini run with an Ollama model name', () => {
      process.env['EMBED_MODEL'] = 'qwen3-embedding:4b';
      expect(resolveEmbedModelFor('gemini')).toBe('gemini-embedding-2');
      expect(resolveEmbedModelFor('ollama')).toBe('qwen3-embedding:4b');
    });

    it('falls back to each backend default when EMBED_MODEL is unset', () => {
      expect(resolveEmbedModelFor('gemini')).toBe('gemini-embedding-2');
      expect(resolveEmbedModelFor('ollama')).toBe('qwen3-embedding:4b');
    });

    it('honours an explicit Gemini model', () => {
      process.env['EMBED_MODEL'] = 'gemini-embedding-2';
      expect(resolveEmbedModelFor('gemini')).toBe('gemini-embedding-2');
    });
  });

  // ── Gate: fresh project ────────────────────────────────────────────────────

  describe('fresh project with no index', () => {
    it('lets the default gemini backend proceed without confirmation', async () => {
      const outcome = await gateBackendAgainstIndex(db, projectDir, 'gemini', false);
      expect(outcome.kind).toBe('ok');
    });

    it('requires confirmation for ollama even though there is nothing to conflict with', async () => {
      const outcome = await gateBackendAgainstIndex(db, projectDir, 'ollama', false);
      expect(outcome.kind).toBe('needs_confirmation');
      if (outcome.kind !== 'needs_confirmation') return;
      expect(outcome.details['error_code']).toBe(ErrorCode.BACKEND_CONFIRMATION_REQUIRED);
      expect(outcome.details['requested_backend']).toBe('ollama');
      expect(outcome.details['existing_index']).toBe('none');
      expect(outcome.message).toMatch(/no index yet/i);
    });

    it('proceeds with ollama once confirmed', async () => {
      const outcome = await gateBackendAgainstIndex(db, projectDir, 'ollama', true);
      expect(outcome.kind).toBe('ok');
    });
  });

  // ── Gate: existing index ───────────────────────────────────────────────────

  describe('existing ollama index', () => {
    beforeEach(() => {
      recordIndexProvenance(db, projectDir, 'ollama', 'qwen3-embedding:4b', 2560);
    });

    it('still asks for confirmation before adding to it with ollama', async () => {
      const outcome = await gateBackendAgainstIndex(db, projectDir, 'ollama', false);
      expect(outcome.kind).toBe('needs_confirmation');
      if (outcome.kind !== 'needs_confirmation') return;
      expect(outcome.details['existing_backend']).toBe('ollama');
    });

    it('proceeds with ollama once confirmed', async () => {
      const outcome = await gateBackendAgainstIndex(db, projectDir, 'ollama', true);
      expect(outcome.kind).toBe('ok');
    });

    it('rejects the default gemini backend rather than mixing vector spaces', async () => {
      await expect(gateBackendAgainstIndex(db, projectDir, 'gemini', false)).rejects.toMatchObject({
        code: ErrorCode.BACKEND_INDEX_MISMATCH,
      });
    });
  });

  describe('existing gemini index', () => {
    beforeEach(() => {
      recordIndexProvenance(db, projectDir, 'gemini', 'gemini-embedding-2', 3072);
    });

    it('lets gemini continue without confirmation', async () => {
      const outcome = await gateBackendAgainstIndex(db, projectDir, 'gemini', false);
      expect(outcome.kind).toBe('ok');
    });

    it('rejects ollama outright, and confirmation does not unlock it', async () => {
      await expect(gateBackendAgainstIndex(db, projectDir, 'ollama', false)).rejects.toMatchObject({
        code: ErrorCode.BACKEND_INDEX_MISMATCH,
      });
      await expect(gateBackendAgainstIndex(db, projectDir, 'ollama', true)).rejects.toMatchObject({
        code: ErrorCode.BACKEND_INDEX_MISMATCH,
      });
    });

    it('names both indexes and the recovery path in the error', async () => {
      const error = await gateBackendAgainstIndex(db, projectDir, 'ollama', true).catch((e) => e as IndexerError);
      expect(error).toBeInstanceOf(IndexerError);
      expect(error.message).toContain('gemini-embedding-2');
      expect(error.message).toContain('delete_project_index');
      expect(error.details?.['existing_vector_dim']).toBe(3072);
      expect(error.details?.['requested_backend']).toBe('ollama');
    });
  });

  // ── Incremental runs: authoritative post-preflight check ───────────────────

  describe('assertPreflightMatchesIndex (incremental safety)', () => {
    it('passes when the probed model and dimension match the index', async () => {
      recordIndexProvenance(db, projectDir, 'gemini', 'gemini-embedding-2', 3072);
      await expect(
        assertPreflightMatchesIndex(db, projectDir, {
          backend: 'gemini', model: 'gemini-embedding-2', vectorDim: 3072,
        }),
      ).resolves.toBeUndefined();
    });

    it('rejects a dimension change within the same backend (e.g. EMBED_DIMENSION)', async () => {
      recordIndexProvenance(db, projectDir, 'gemini', 'gemini-embedding-2', 3072);
      await expect(
        assertPreflightMatchesIndex(db, projectDir, {
          backend: 'gemini', model: 'gemini-embedding-2', vectorDim: 1536,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.BACKEND_INDEX_MISMATCH });
    });

    it('rejects a model change within the same backend', async () => {
      recordIndexProvenance(db, projectDir, 'gemini', 'gemini-embedding-2', 3072);
      await expect(
        assertPreflightMatchesIndex(db, projectDir, {
          backend: 'gemini', model: 'some-other-gemini-model', vectorDim: 3072,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.BACKEND_INDEX_MISMATCH });
    });

    it('allows anything on a project with no recorded index', async () => {
      await expect(
        assertPreflightMatchesIndex(db, projectDir, {
          backend: 'gemini', model: 'gemini-embedding-2', vectorDim: 3072,
        }),
      ).resolves.toBeUndefined();
    });
  });

  // ── Provenance record ──────────────────────────────────────────────────────

  describe('recordIndexProvenance', () => {
    it('stores backend, model and dimension for the project', () => {
      recordIndexProvenance(db, projectDir, 'gemini', 'gemini-embedding-2', 3072);
      const meta = new IndexMetaRepo(db).get(projectDir);
      expect(meta).toMatchObject({
        embed_backend: 'gemini',
        embed_model:   'gemini-embedding-2',
        vector_dim:    3072,
      });
    });

    it('is idempotent and keeps created_at while bumping updated_at', () => {
      recordIndexProvenance(db, projectDir, 'gemini', 'gemini-embedding-2', 3072);
      const first = new IndexMetaRepo(db).get(projectDir)!;
      recordIndexProvenance(db, projectDir, 'gemini', 'gemini-embedding-2', 3072);
      const second = new IndexMetaRepo(db).get(projectDir)!;
      expect(second.created_at).toBe(first.created_at);
      expect(second.updated_at).toBeGreaterThanOrEqual(first.updated_at);
    });
  });
});
