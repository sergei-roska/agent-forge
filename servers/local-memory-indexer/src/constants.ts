export const SCHEMA_VERSION = '1.0';

/** Minimum schema_version the indexer will tolerate in an existing table. */
export const MIN_COMPATIBLE_SCHEMA_VERSION = '1.0';

/** Field name used in both SQLite chunks_queue and LanceDB chunks table. */
export const SCHEMA_VERSION_FIELD = 'schema_version';

export const DEFAULT_BACKEND = 'openrouter' as const;

export const DEFAULT_OPENROUTER_EMBED_MODEL = 'qwen/qwen3-embedding-8b';
export const DEFAULT_ENRICH_MODEL = 'meta-llama/llama-3.2-3b-instruct:free';

/** Nominal vector dimensions per model. Advisory only. */
export const NOMINAL_VECTOR_DIMS: Record<string, number> = {
  'qwen/qwen3-embedding-8b': 4096,
  // Legacy keys for indexes built before the migration:
  'google/gemini-embedding-2': 3072,
  'gemini-embedding-2': 3072,
  'qwen3-embedding:4b': 2560,
};

export const DEFAULT_BATCH_SIZE_OPENROUTER = 20;

export const DEFAULT_MAX_FILE_SIZE_KB = 512;
export const DEFAULT_CHUNK_MAX_LINES = 120;
export const DEFAULT_MAX_CHUNK_CHARS = 4000;
export const DEFAULT_TOP_K_BEFORE_RERANK = 50;

export const IVF_REBUILD_THRESHOLD = 5000;
export const LOCK_TTL_MS = 10 * 60 * 1000;
export const MAX_PARSE_RETRIES = 3;

export const LOCK_NAME = (projectPath: string) => `indexer:${projectPath}`;
