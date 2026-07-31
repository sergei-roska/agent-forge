export const SCHEMA_VERSION = '1.0';

/** Minimum schema_version the indexer will tolerate in an existing table. */
export const MIN_COMPATIBLE_SCHEMA_VERSION = '1.0';

/** Field name used in both SQLite chunks_queue and LanceDB chunks table. */
export const SCHEMA_VERSION_FIELD = 'schema_version';

/**
 * Backend used when the caller does not name one explicitly.
 * Gemini is the only backend an agent may select implicitly — every other
 * backend requires an explicit `backend` argument plus confirmation, because
 * switching backends changes the vector space of the whole index.
 */
export const DEFAULT_BACKEND = 'gemini' as const;

/** Per-backend default embedding models. A single shared default cannot work:
 *  the model name is backend-specific and mixing them silently mislabels the index. */
export const DEFAULT_OLLAMA_EMBED_MODEL = 'qwen3-embedding:4b';
export const DEFAULT_GEMINI_EMBED_MODEL = 'gemini-embedding-2';
export const DEFAULT_OPENROUTER_EMBED_MODEL = 'google/gemini-embedding-2';

export const DEFAULT_ENRICH_MODEL = 'granite4.1:3b';

/** Nominal vector dimensions per model, used to describe a backend before any
 *  network call (confirmation prompts, mismatch reports). Advisory only —
 *  the authoritative dimension always comes from probeVectorDim(). */
export const NOMINAL_VECTOR_DIMS: Record<string, number> = {
  'gemini-embedding-2': 3072,
  'google/gemini-embedding-2': 3072,
  'qwen3-embedding:4b': 2560,
  'openai/text-embedding-3-small': 1536,
  'openai/text-embedding-3-large': 3072,
};

export const DEFAULT_BATCH_SIZE_OLLAMA = 20;
export const DEFAULT_BATCH_SIZE_GEMINI = 15;
export const DEFAULT_GEMINI_MAX_RPM = 90;
export const DEFAULT_GEMINI_MAX_TPM = 27000;

export const DEFAULT_MAX_FILE_SIZE_KB = 512;
export const DEFAULT_CHUNK_MAX_LINES = 120;
export const DEFAULT_MAX_CHUNK_CHARS = 4000;
export const DEFAULT_TOP_K_BEFORE_RERANK = 50;

export const IVF_REBUILD_THRESHOLD = 5000;
export const LOCK_TTL_MS = 10 * 60 * 1000;
export const MAX_PARSE_RETRIES = 3;

export const LOCK_NAME = (projectPath: string) => `indexer:${projectPath}`;
