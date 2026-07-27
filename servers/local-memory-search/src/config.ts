import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { SCHEMA_VERSION, DEFAULT_RERANK_MODEL } from './constants.js';

import { resolveGoogleApiKey } from './embedding/googleApiKey.js';

export interface SearchConfig {
  /** Root dir for all per-project LanceDB + SQLite data. Shared with local-memory-indexer. */
  dataRoot: string;
  defaultProjectPath: string;
  ollamaBaseUrl: string;
  /**
   * EMBED_MODEL override, or undefined. Not defaulted: the model is dictated by
   * the index's own provenance, not by configuration — a config-level default
   * would only be a way to disagree with the index.
   */
  embedModel?: string;
  embedDimension?: number;
  geminiApiKey?: string;
  /** LLM used for optional query-time re-ranking. */
  rerankModel: string;
  schemaVersion: string;
}

export function getConfig(): SearchConfig {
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
    rerankModel: process.env['RERANK_MODEL'] ?? DEFAULT_RERANK_MODEL,
    schemaVersion: SCHEMA_VERSION,
  };
}

/** Resolve the effective project path: explicit arg → default → throw-friendly empty. */
export function resolveProjectPath(projectPath?: string): string {
  const raw = projectPath?.trim();
  if (raw) return resolve(raw);
  return getConfig().defaultProjectPath;
}
