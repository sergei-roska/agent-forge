import { homedir } from 'node:os';
import { isAbsolute, resolve, sep } from 'node:path';
import { SCHEMA_VERSION, DEFAULT_RERANK_MODEL } from './constants.js';
import { resolveOpenRouterApiKey } from './embedding/openrouterApiKey.js';
import { resolveProjectIdentity } from './storage/paths.js';

export interface SearchConfig {
  dataRoot: string;
  defaultProjectPath: string;
  openrouterBaseUrl: string;
  openrouterApiKey?: string;
  embedModel?: string;
  embedDimension?: number;
  /** Model used for optional query-time re-ranking via /rerank endpoint. */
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
    openrouterBaseUrl: process.env['OPENROUTER_BASE_URL'] ?? 'https://openrouter.ai/api/v1',
    openrouterApiKey: resolveOpenRouterApiKey(),
    embedModel: process.env['EMBED_MODEL'],
    embedDimension: process.env['EMBED_DIMENSION'] ? Number(process.env['EMBED_DIMENSION']) : undefined,
    rerankModel: process.env['RERANK_MODEL'] ?? DEFAULT_RERANK_MODEL,
    schemaVersion: SCHEMA_VERSION,
  };
}

export function resolveProjectPath(projectPath?: string): string {
  const raw = projectPath?.trim();
  const requested = raw || getConfig().defaultProjectPath;
  // Leave malformed inputs for validateProject() to report in its normal error
  // envelope. Resolving them first would hide relative paths and traversal segments.
  if (!isAbsolute(requested) || requested.includes('\0') || requested.split(sep).includes('..')) {
    return requested;
  }
  return resolveProjectIdentity(requested);
}
