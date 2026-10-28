export const ErrorCode = {
  DATABASE_LOCKED: 'DATABASE_LOCKED',
  SCHEMA_MISMATCH: 'SCHEMA_MISMATCH',
  PHASE1_PARSE_ERROR: 'PHASE1_PARSE_ERROR',
  EMBEDDING_BACKEND_UNAVAILABLE: 'EMBEDDING_BACKEND_UNAVAILABLE',
  CONCURRENT_INDEXING_REJECTED: 'CONCURRENT_INDEXING_REJECTED',
  LEASE_LOST: 'LEASE_LOST',
  PROJECT_PATH_REQUIRED: 'PROJECT_PATH_REQUIRED',
  RUN_NOT_FOUND: 'RUN_NOT_FOUND',
  PATH_TRAVERSAL: 'PATH_TRAVERSAL',
  /** Requested backend differs from the one the existing index was built with.
   *  Unrecoverable without delete_project_index — vector spaces cannot be mixed. */
  BACKEND_INDEX_MISMATCH: 'BACKEND_INDEX_MISMATCH',
  /** A non-default backend was requested without confirm_backend=true. */
  BACKEND_CONFIRMATION_REQUIRED: 'BACKEND_CONFIRMATION_REQUIRED',
  /** enrich=true but the enrichment model is unreachable. */
  ENRICHMENT_BACKEND_UNAVAILABLE: 'ENRICHMENT_BACKEND_UNAVAILABLE',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export class IndexerError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'IndexerError';
  }
}

export class LeaseLostError extends IndexerError {
  constructor(message = 'Project lease was lost; stopping before further writes.', details?: Record<string, unknown>) {
    super(ErrorCode.LEASE_LOST, message, details);
    this.name = 'LeaseLostError';
  }
}
