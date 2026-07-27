import { homedir } from 'node:os';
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

export interface IndexerConfig {
  /** Root dir for all per-project LanceDB + SQLite data. Shared with local-memory-search. */
  dataRoot: string;
  defaultProjectPath: string;
  ollamaBaseUrl: string;
  /**
   * EMBED_MODEL override, or undefined to let the selected backend apply its own
   * default. Deliberately not defaulted here: a single shared default cannot be
   * right for two backends, and presuming one would mislabel the other's index.
   */
  embedModel?: string;
  embedDimension?: number;
  geminiApiKey?: string;
  geminiMaxRpm: number;
  geminiMaxTpm: number;
  enrichModel: string;
  maxFileSizeKb: number;
  chunkMaxLines: number;
  lockTtlMs: number;
  schemaVersion: string;
  enrichConcurrency: number;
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
    embedModel: process.env['EMBED_MODEL'],
    embedDimension: process.env['EMBED_DIMENSION'] ? Number(process.env['EMBED_DIMENSION']) : undefined,
    geminiApiKey: resolveGoogleApiKey(),
    geminiMaxRpm: Number(process.env['GEMINI_MAX_RPM'] ?? DEFAULT_GEMINI_MAX_RPM),
    geminiMaxTpm: Number(process.env['GEMINI_MAX_TPM'] ?? DEFAULT_GEMINI_MAX_TPM),
    enrichModel: process.env['ENRICH_MODEL'] ?? DEFAULT_ENRICH_MODEL,
    maxFileSizeKb: Number(process.env['MAX_FILE_SIZE_KB'] ?? DEFAULT_MAX_FILE_SIZE_KB),
    chunkMaxLines: DEFAULT_CHUNK_MAX_LINES,
    lockTtlMs: LOCK_TTL_MS,
    schemaVersion: SCHEMA_VERSION,
    enrichConcurrency: Number(process.env['ENRICH_CONCURRENCY'] ?? 4),
  };
}

