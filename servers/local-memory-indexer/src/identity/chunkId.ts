import { createHash } from 'node:crypto';

export interface ChunkIdParams {
  project_path: string;
  file_path: string;
  start_line: number;
  end_line: number;
  /** SHA-256 hex of the chunk's raw_text — pass the full hash, prefix is taken internally. */
  content_hash: string;
  /** Source-order ordinal for chunks that share the same source line range. */
  fragment_ordinal?: number;
}

/** Twelve hex digits cover ordinals through 2^48 - 1 without unsafe integers. */
const FRAGMENT_ORDINAL_MAX = 0xffff_ffff_ffff;
const FRAGMENT_ORDINAL_WIDTH = 12;

function validateFragmentOrdinal(ordinal: number): void {
  if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal > FRAGMENT_ORDINAL_MAX) {
    throw new RangeError(`fragment_ordinal must be a safe integer between 0 and ${FRAGMENT_ORDINAL_MAX}.`);
  }
}

export interface ChunkLineRange {
  start_line: number;
  end_line: number;
}

/**
 * Assign source-order ordinals only to chunks whose line range is shared.
 * Input order is the deterministic emission order from the chunker.
 */
export function fragmentOrdinalsForChunks(chunks: readonly ChunkLineRange[]): Array<number | undefined> {
  const counts = new Map<string, number>();
  const keyFor = (chunk: ChunkLineRange) => `${chunk.start_line}\u0000${chunk.end_line}`;

  for (const chunk of chunks) {
    const key = keyFor(chunk);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const ordinals = new Map<string, number>();
  return chunks.map((chunk) => {
    const key = keyFor(chunk);
    if ((counts.get(key) ?? 0) < 2) return undefined;
    const ordinal = ordinals.get(key) ?? 0;
    validateFragmentOrdinal(ordinal);
    ordinals.set(key, ordinal + 1);
    return ordinal;
  });
}

/**
 * Deterministic chunk identifier.
 * Formula: sha256(project_path|file_path|start_line|end_line|content_hash_prefix)
 * where content_hash_prefix = first 16 hex chars of sha256(raw_text).
 */
export function computeChunkId(params: ChunkIdParams): string {
  const { project_path, file_path, start_line, end_line, content_hash, fragment_ordinal } = params;
  if (fragment_ordinal !== undefined) validateFragmentOrdinal(fragment_ordinal);
  const content_hash_prefix = content_hash.slice(0, 16);
  const input = `${project_path}|${file_path}|${start_line}|${end_line}|${content_hash_prefix}`
    + (fragment_ordinal === undefined ? '' : `|fragment_ordinal=${fragment_ordinal}`);
  const digest = createHash('sha256').update(input, 'utf8').digest('hex');
  if (fragment_ordinal === undefined) return digest;

  // The fixed-width ASCII prefix makes same-range fragments sort by source order
  // in both SQLite and LanceDB while leaving ordinary chunk IDs unchanged.
  const ordinalPrefix = fragment_ordinal.toString(16).padStart(FRAGMENT_ORDINAL_WIDTH, '0');
  return `f${ordinalPrefix}_${digest}`;
}

/** Convenience: hash raw_text, then compute the chunk ID. */
export function computeChunkIdFromText(params: Omit<ChunkIdParams, 'content_hash'> & { raw_text: string }): {
  chunk_id: string;
  content_hash: string;
} {
  const content_hash = createHash('sha256').update(params.raw_text, 'utf8').digest('hex');
  const chunk_id = computeChunkId({ ...params, content_hash });
  return { chunk_id, content_hash };
}
