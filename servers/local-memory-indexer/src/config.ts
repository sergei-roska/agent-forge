import { cpus, homedir } from 'node:os';
import { resolve } from 'node:path';
import {
  SCHEMA_VERSION,
  DEFAULT_ENRICH_MODEL,
  DEFAULT_MAX_FILE_SIZE_KB,
  DEFAULT_CHUNK_MAX_LINES,
  LOCK_TTL_MS,
  DEFAULT_GEMINI_MAX_RPM,
  DEFAULT_GEMINI_MAX_TPM,
} from './constants.js';

import { resolveGoogleApiKey } from './indexer/embedding/googleApiKey.js';
import { resolveOpenRouterApiKey } from './indexer/embedding/openrouterApiKey.js';

export interface IndexerConfig {
  /** Root dir for all per-project LanceDB + SQLite data. Shared with local-memory-search. */
  dataRoot: string;
  defaultProjectPath: string;
  ollamaBaseUrl: string;
  openrouterBaseUrl?: string;
  /**
   * EMBED_MODEL override, or undefined to let the selected backend apply its own
   * default. Deliberately not defaulted here: a single shared default cannot be
   * right for two backends, and presuming one would mislabel the other's index.
   */
  embedModel?: string;
  embedDimension?: number;
  geminiApiKey?: string;
  openrouterApiKey?: string;
  geminiMaxRpm: number;
  geminiMaxTpm: number;
  enrichModel: string;
  maxFileSizeKb: number;
  chunkMaxLines: number;
  lockTtlMs: number;
  schemaVersion: string;
  enrichConcurrency: number;
  /**
   * Worker threads for the discovery scan, and concurrent file hashes in the
   * fingerprint diff. Both are all-core CPU bursts, so they are capped rather
   * than scaled to the core count: on a thermally constrained laptop saturating
   * every hyperthread is what trips thermal shutdown, and the extra threads buy
   * little anyway (the work is syscall- and hash-bound, not parallel-friendly).
   * Override with SCAN_WORKERS / HASH_CONCURRENCY.
   */
  scanWorkers: number;
  hashConcurrency: number;
}

/**
 * Default CPU budget for the discovery phase: a quarter of the logical CPUs,
 * i.e. half the physical cores on a hyperthreaded machine. Deliberately
 * conservative — see the field docs above.
 */
export function defaultCpuBudget(): number {
  return Math.max(2, Math.floor(cpus().length / 4));
}

export function getConfig(): IndexerConfig {
  return {
    dataRoot: resolve(
      process.env['LOCAL_VECTOR_SEARCH_DATA_ROOT'] ??
        `${homedir()}/.agent-forge/local-memory-search`,
    ),
    defaultProjectPath: resolve(
      process.env['LOCAL_VECTOR_SEARCH_DEFAULT_PROJECT'] ?? process.cwd(),
    ),
    ollamaBaseUrl: process.env['OLLAMA_BASE_URL'] ?? 'http://127.0.0.1:11434',
    openrouterBaseUrl: process.env['OPENROUTER_BASE_URL'] ?? 'https://openrouter.ai/api/v1',
    embedModel: process.env['EMBED_MODEL'],
    embedDimension: process.env['EMBED_DIMENSION'] ? Number(process.env['EMBED_DIMENSION']) : undefined,
    geminiApiKey: resolveGoogleApiKey(),
    openrouterApiKey: resolveOpenRouterApiKey(),
    geminiMaxRpm: Number(process.env['GEMINI_MAX_RPM'] ?? DEFAULT_GEMINI_MAX_RPM),
    geminiMaxTpm: Number(process.env['GEMINI_MAX_TPM'] ?? DEFAULT_GEMINI_MAX_TPM),
    enrichModel: process.env['ENRICH_MODEL'] ?? DEFAULT_ENRICH_MODEL,
    maxFileSizeKb: Number(process.env['MAX_FILE_SIZE_KB'] ?? DEFAULT_MAX_FILE_SIZE_KB),
    chunkMaxLines: DEFAULT_CHUNK_MAX_LINES,
    lockTtlMs: LOCK_TTL_MS,
    schemaVersion: SCHEMA_VERSION,
    enrichConcurrency: Number(process.env['ENRICH_CONCURRENCY'] ?? 4),
    scanWorkers: Number(process.env['SCAN_WORKERS'] ?? defaultCpuBudget()),
    hashConcurrency: Number(process.env['HASH_CONCURRENCY'] ?? defaultCpuBudget()),
  };
}

