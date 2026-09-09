import { getConfig } from '../config.js';
import type { ScoredResult } from './types.js';

/**
 * Cross-encoder re-rank via OpenRouter /rerank endpoint (qwen/qwen3-reranker-8b).
 *
 * Takes the top-N candidates (<=20) and sends them to the /rerank endpoint.
 * Each document is the chunk's text snippet. Returns sorted results with highest
 * relevance_score first. If the API is unreachable or returns an error, returns
 * `applied: false` and the original order - the caller emits the `rerank_unavailable` warning.
 */
export interface RerankOutcome {
  results: ScoredResult[];
  applied: boolean;
}

export async function rerankWithLlm(
  query: string,
  results: ScoredResult[],
  maxCandidates = 20,
): Promise<RerankOutcome> {
  if (results.length <= 1) return { results, applied: false };

  const cfg = getConfig();
  if (!cfg.openrouterApiKey) return { results, applied: false };

  const candidates = results.slice(0, Math.min(maxCandidates, results.length));
  const tail = results.slice(candidates.length);

  // Build document texts for the reranker. Use the chunk text truncated to 400 chars.
  const documents = candidates.map((r) =>
    (r.row.text ?? r.row.raw_text ?? '').slice(0, 400).replace(/\s+/g, ' '),
  );

  const baseUrl = cfg.openrouterBaseUrl.replace(/\/+$/, '');

  try {
    const res = await fetch(`${baseUrl}/rerank`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${cfg.openrouterApiKey}`,
        'HTTP-Referer': 'https://github.com/agent-forge',
        'X-Title': 'Agent Forge Local Memory Search',
      },
      body: JSON.stringify({
        model: cfg.rerankModel,
        query,
        documents,
        top_n: candidates.length,
      }),
      signal: AbortSignal.timeout(20_000),
    });

    if (!res.ok) return { results, applied: false };

    const json = (await res.json()) as {
      results?: { index: number; relevance_score: number }[];
    };

    if (!Array.isArray(json.results) || json.results.length === 0) {
      return { results, applied: false };
    }

    // Sort by relevance_score descending, then map back to ScoredResult.
    const sorted = [...json.results].sort((a, b) => b.relevance_score - a.relevance_score);
    const reordered = sorted
      .map((r) => candidates[r.index])
      .filter((r): r is ScoredResult => r !== undefined);

    // Append any candidates not returned by the reranker (edge case), then the tail.
    const returnedIndices = new Set(sorted.map((r) => r.index));
    const unreturned = candidates.filter((_, i) => !returnedIndices.has(i));

    return { results: [...reordered, ...unreturned, ...tail], applied: true };
  } catch {
    return { results, applied: false };
  }
}
