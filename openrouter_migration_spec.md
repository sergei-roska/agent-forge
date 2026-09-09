# Spec: Migrate local-memory-indexer and local-memory-search to OpenRouter-only

## Context and Goal

The repository is at `/home/sr/Projects/Workspace/agent-forge`.
Two MCP servers need to be migrated to use **OpenRouter exclusively**:
- `servers/local-memory-indexer` - indexes code into a LanceDB vector store
- `servers/local-memory-search` - queries the vector store

Both servers previously supported three backends: Gemini (Google), Ollama (local), and OpenRouter.
The goal is to **remove Gemini and Ollama completely** and use only OpenRouter.

## Chosen Models (FINAL, do not change)

| Role | Model slug | OpenRouter endpoint |
|---|---|---|
| Embeddings | `qwen/qwen3-embedding-8b` | `POST /api/v1/embeddings` |
| Reranker | `qwen/qwen3-reranker-8b` | `POST /api/v1/rerank` |
| Enrichment (chat) | `meta-llama/llama-3.2-3b-instruct:free` | `POST /api/v1/chat/completions` |

OpenRouter base URL: `https://openrouter.ai/api/v1`
API key resolution: `OPENROUTER_API_KEY` env var, or file `~/.config/agent-forge/openrouter.key`
(The resolver already exists at `servers/local-memory-indexer/src/indexer/embedding/openrouterApiKey.ts`)

## Current State - What Has Already Been Changed

The following files were **already modified** before this spec was written:

### local-memory-indexer (partially done)

**`src/constants.ts`** - DONE. Key changes made:
- `DEFAULT_BACKEND = 'openrouter'`
- `DEFAULT_OPENROUTER_EMBED_MODEL = 'google/gemini-embedding-2'` << **MUST BE UPDATED** to `'qwen/qwen3-embedding-8b'`
- `DEFAULT_ENRICH_MODEL = 'meta-llama/llama-3.2-3b-instruct:free'`
- Removed Gemini/Ollama batch size and rate limit constants
- Added `DEFAULT_BATCH_SIZE_OPENROUTER = 20`
- `NOMINAL_VECTOR_DIMS` updated (kept legacy Gemini/Ollama keys for backward compat)

**`src/config.ts`** - DONE. Key changes:
- Removed `ollamaBaseUrl`, `geminiApiKey`, `geminiMaxRpm`, `geminiMaxTpm`
- Only `openrouterBaseUrl` and `openrouterApiKey` remain

**`src/indexer/embedding/EmbeddingBackendFactory.ts`** - DONE. Key changes:
- Removed Gemini and Ollama branches
- Only `OpenRouterBackend` is used
- `BackendOption = 'openrouter'`, `ResolvedBackend = 'openrouter'`
- `resolveBackendChoice` function REMOVED
- `resolveEmbedModelFor` updated - **MUST VERIFY** it returns `'qwen/qwen3-embedding-8b'` by default

### Files NOT yet changed (your task):

All files below must still be modified.

---

## Part 1: local-memory-indexer - Remaining Changes

### 1.1 Fix DEFAULT_OPENROUTER_EMBED_MODEL in constants.ts

**File:** `servers/local-memory-indexer/src/constants.ts`

The constant was set to `'google/gemini-embedding-2'` but must be `'qwen/qwen3-embedding-8b'`.
Also update `NOMINAL_VECTOR_DIMS`:

```typescript
export const DEFAULT_OPENROUTER_EMBED_MODEL = 'qwen/qwen3-embedding-8b';

export const NOMINAL_VECTOR_DIMS: Record<string, number> = {
  'qwen/qwen3-embedding-8b': 4096,   // Qwen3-Embedding-8B output dim
  // Legacy keys for indexes built before the migration:
  'google/gemini-embedding-2': 3072,
  'gemini-embedding-2': 3072,
  'qwen3-embedding:4b': 2560,
};
```

> Note: Qwen3-Embedding-8B default output dimension is **4096**. It supports MRL
> (Matryoshka Representation Learning) so it can output smaller dims, but 4096 is default.
> Verify this by running a probe embed and checking vector length - the NOMINAL value is advisory only.

### 1.2 NEW: src/indexer/enrichment/OpenRouterEnricher.ts

Create this file. It is a drop-in replacement for `GraniteEnricher` and must implement
the same public interface: `enrich(rawText, astMetadata): Promise<EnrichResult | null>`.

```typescript
import type { AstMetadata } from '../chunking/AstChunker.js';
import { getConfig } from '../../config.js';

export interface EnrichResult {
  summary: string;
  tags: string[];
  /** Ready-to-embed text: [SUMMARY]\n...\n[TAGS]\n...\n[CODE]\n... */
  enriched_text: string;
}

const PROMPT_TEMPLATE = (meta: AstMetadata, code: string) =>
  `You are a code indexing assistant. Analyze the following ${meta.language ?? 'code'} snippet and respond with exactly two sections:\n\n[SUMMARY]\nOne sentence describing what this code does.\n\n[TAGS]\nComma-separated technical tags (language, patterns, libraries, key identifiers). Max 10 tags.\n\n[CODE]\n${code}`;

const SECTION_SUMMARY = /\[SUMMARY\]\s*([\s\S]*?)(?=\[TAGS\]|\[CODE\]|$)/i;
const SECTION_TAGS    = /\[TAGS\]\s*([\s\S]*?)(?=\[CODE\]|$)/i;

/**
 * Pre-embedding enrichment via OpenRouter chat completions.
 * Uses meta-llama/llama-3.2-3b-instruct:free (free tier, fast, sufficient for summary/tags).
 * Returns null on any failure - caller skips enrichment gracefully.
 */
export class OpenRouterEnricher {
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly model: string;
  private modelAvailable: boolean | null = null;

  constructor(model: string, apiKey?: string, baseUrl?: string) {
    const cfg = getConfig();
    this.model = model;
    this.apiKey = apiKey ?? cfg.openrouterApiKey;
    this.baseUrl = (baseUrl ?? cfg.openrouterBaseUrl).replace(/\/+$/, '');
  }

  async enrich(rawText: string, astMetadata: AstMetadata): Promise<EnrichResult | null> {
    if (!this.apiKey) return null;
    if (!(await this.checkAvailable())) return null;

    const prompt = PROMPT_TEMPLATE(astMetadata, rawText.slice(0, 2000));

    let responseText: string;
    try {
      const res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.apiKey}`,
          'HTTP-Referer': 'https://github.com/agent-forge',
          'X-Title': 'Agent Forge Local Memory Indexer',
        },
        body: JSON.stringify({
          model: this.model,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0,
          max_tokens: 256,
        }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      responseText = json.choices?.[0]?.message?.content ?? '';
    } catch {
      return null;
    }

    return this.parseResponse(responseText, rawText);
  }

  private parseResponse(response: string, rawText: string): EnrichResult | null {
    const summaryMatch = SECTION_SUMMARY.exec(response);
    const tagsMatch    = SECTION_TAGS.exec(response);

    const summary = summaryMatch?.[1]?.trim() ?? '';
    const tagsRaw = tagsMatch?.[1]?.trim() ?? '';
    const tags = tagsRaw
      .split(/[,\n]+/)
      .map((t) => t.trim().toLowerCase())
      .filter((t) => t.length > 0 && t.length < 60)
      .slice(0, 10);

    if (!summary && tags.length === 0) return null;

    const enriched_text = [
      summary ? `[SUMMARY]\n${summary}` : '',
      tags.length ? `[TAGS]\n${tags.join(', ')}` : '',
      `[CODE]\n${rawText}`,
    ]
      .filter(Boolean)
      .join('\n');

    return { summary, tags, enriched_text };
  }

  async isAvailable(): Promise<boolean> {
    return this.checkAvailable();
  }

  private async checkAvailable(): Promise<boolean> {
    if (this.modelAvailable !== null) return this.modelAvailable;
    if (!this.apiKey) { this.modelAvailable = false; return false; }

    // For OpenRouter, we do a minimal chat completion as a health probe.
    // We don't have a /tags endpoint like Ollama - instead just try a tiny request.
    try {
      const res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.apiKey}`,
          'HTTP-Referer': 'https://github.com/agent-forge',
          'X-Title': 'Agent Forge Local Memory Indexer',
        },
        body: JSON.stringify({
          model: this.model,
          messages: [{ role: 'user', content: 'hi' }],
          max_tokens: 1,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      this.modelAvailable = res.ok || res.status === 429; // 429 means reachable but rate limited
    } catch {
      this.modelAvailable = false;
    }

    return this.modelAvailable;
  }
}
```

### 1.3 DELETE: src/indexer/enrichment/GraniteEnricher.ts

Delete this file. It uses the Ollama `/api/generate` endpoint which is being removed.

### 1.4 DELETE: src/indexer/embedding/googleApiKey.ts

Delete this file. Google API key resolution is no longer needed.

### 1.5 DELETE: src/indexer/embedding/backends/GeminiBackend.ts

Delete this file.

### 1.6 DELETE: src/indexer/embedding/backends/OllamaBackend.ts

Delete this file.

### 1.7 MODIFY: src/indexer/embedding/EmbeddingBackend.ts

Change the `name` union types to only include `'openrouter'`:

```typescript
// Before:
name: 'ollama' | 'gemini' | 'openrouter';
// ...
readonly name: 'ollama' | 'gemini' | 'openrouter';

// After:
name: 'openrouter';
// ...
readonly name: 'openrouter';
```

Also remove `ModelVerificationResult` interface if it was only used by `OllamaBackend`.

### 1.8 MODIFY: src/indexer/embedding/backendGuard.ts

The current `backendGuard.ts` has Gemini/Ollama-aware logic. It needs simplification:

Key changes:
- Remove `isGeminiCompatible` logic (no longer needed)
- The `gateBackendAgainstIndex` function: remove the `confirmed` / confirmation gate entirely.
  OpenRouter is now the only and default backend - no user confirmation is ever needed.
- Keep dimension mismatch check (critical for catching index incompatibilities)
- Keep `readExistingIndexFacts`, `assertPreflightMatchesIndex`, `recordIndexProvenance`

The simplified gate logic:
```typescript
export async function gateBackendAgainstIndex(
  db: Database.Database,
  projectPath: string,
): Promise<BackendGateOutcome> {
  const requested = descriptorFor('openrouter');
  const facts     = await readExistingIndexFacts(db, projectPath);

  const existingBackend = facts.meta?.embed_backend;

  // Reject if index was built with a different backend (incompatible vector space).
  // 'gemini' and 'openrouter' are compatible if the model was google/gemini-embedding-2.
  const isCompatible =
    !existingBackend ||
    existingBackend === 'openrouter' ||
    existingBackend === 'gemini'; // legacy indexes built with Gemini backend

  if (!isCompatible) {
    throw mismatch(requested, facts, `Index was built with "${existingBackend}", not "openrouter".`);
  }

  // Legacy index: dimension check.
  if (facts.legacyUnknownProvenance) {
    const expected = requested.vector_dim;
    if (expected !== undefined && facts.vectorDim !== undefined && expected !== facts.vectorDim) {
      throw mismatch(
        requested,
        facts,
        `Existing index has ${facts.vectorDim}-dimensional vectors, incompatible with openrouter (${expected}).`,
      );
    }
  }

  return { kind: 'ok', requested, existing: facts };
}
```

> IMPORTANT: Remove the `confirmed: boolean` parameter from `gateBackendAgainstIndex` signature.
> Update all call sites in `RunCoordinator.ts` accordingly.

> IMPORTANT: `EmbeddingBackendFactory.ts` was already refactored. The `describeBackend` function
> now has signature `describeBackend(model: string): string` (no `backend` parameter).
> The `nominalVectorDim` function now has signature `nominalVectorDim(model: string, cfg?): number | undefined`.
> The `descriptorFor` helper inside `backendGuard.ts` calls these -  update it to match the new signatures.
> Also: `resolveEmbedModelFor` now takes only `cfg?` (no `backend` argument) -  update accordingly.


### 1.9 MODIFY: src/indexer/embedding/EmbedConsumer.ts

- Replace `import { GraniteEnricher }` with `import { OpenRouterEnricher }`
- Replace `new GraniteEnricher(cfg.enrichModel, cfg.ollamaBaseUrl)` with `new OpenRouterEnricher(cfg.enrichModel)`
- Fix any type references from `GraniteEnricher` to `OpenRouterEnricher`
- Remove `BackendOption` import from EmbeddingBackendFactory (it no longer exists as a union)

### 1.10 MODIFY: src/indexer/RunCoordinator.ts

This is the main orchestrator. Changes needed:

- Replace `import { GraniteEnricher }` with `import { OpenRouterEnricher }`
- Remove imports of `DEFAULT_GEMINI_EMBED_MODEL`, `DEFAULT_OLLAMA_EMBED_MODEL` (removed from constants)
- Remove imports of `resolveBackendChoice`, `ResolvedBackend` (removed from Factory)
- Replace `new GraniteEnricher(cfg.enrichModel, cfg.ollamaBaseUrl)` with `new OpenRouterEnricher(cfg.enrichModel)`
- In `_preflightEnricher()`: update error message to mention OpenRouter instead of Ollama
- In `_preflightBackend()`: remove `backend` and `confirm_backend` parameters from `start_indexing` handling
- Update call to `gateBackendAgainstIndex` - remove `resolved` and `confirmed` params (see 1.8)

### 1.11 MODIFY: src/contracts/startIndexing.schema.ts

The `backend` and `confirm_backend` fields must be removed (or made no-op):

```typescript
// REMOVE these two fields entirely:
backend: z.enum(['gemini', 'ollama', 'openrouter', 'auto']).default('gemini')...
confirm_backend: z.boolean().default(false)...

// UPDATE batch_size description:
batch_size: z.number().int().optional()
  .describe('Phase 2 embedding batch size (default: 20 for OpenRouter).'),
```

Also update `START_INDEXING_JSON_SCHEMA` constant at the bottom of the file to match.

---

## Part 2: local-memory-search - Remaining Changes

### 2.1 MODIFY: src/constants.ts

```typescript
// Change:
export const DEFAULT_BACKEND = 'openrouter' as const;  // was 'gemini'

// Change:
export const DEFAULT_RERANK_MODEL = 'qwen/qwen3-reranker-8b';  // was 'granite4.1:3b'

// Add OpenRouter embed model:
export const DEFAULT_OPENROUTER_EMBED_MODEL = 'qwen/qwen3-embedding-8b';

// Update NOMINAL_VECTOR_DIMS:
export const NOMINAL_VECTOR_DIMS: Record<string, number> = {
  [DEFAULT_OPENROUTER_EMBED_MODEL]: 4096,  // Qwen3-Embedding-8B
  // Legacy entries for backward compat:
  [DEFAULT_GEMINI_EMBED_MODEL]: 3072,
  [DEFAULT_OLLAMA_EMBED_MODEL]: 2560,
};

// Update BACKEND_BY_VECTOR_DIM - add openrouter entry, keep legacy:
export const BACKEND_BY_VECTOR_DIM: Record<number, { backend: 'gemini' | 'ollama' | 'openrouter'; model: string }> = {
  4096: { backend: 'openrouter', model: DEFAULT_OPENROUTER_EMBED_MODEL },
  3072: { backend: 'gemini',     model: DEFAULT_GEMINI_EMBED_MODEL },
  2560: { backend: 'ollama',     model: DEFAULT_OLLAMA_EMBED_MODEL },
};
```

### 2.2 MODIFY: src/config.ts

```typescript
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { SCHEMA_VERSION, DEFAULT_RERANK_MODEL } from './constants.js';
import { resolveOpenRouterApiKey } from './embedding/openrouterApiKey.js';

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
  if (raw) return resolve(raw);
  return getConfig().defaultProjectPath;
}
```

### 2.3 NEW: src/embedding/openrouterApiKey.ts

Copy this file verbatim from:
`servers/local-memory-indexer/src/indexer/embedding/openrouterApiKey.ts`

It resolves `OPENROUTER_API_KEY` env var or reads from `~/.config/agent-forge/openrouter.key`.

### 2.4 DELETE: src/embedding/googleApiKey.ts

Delete. Google API key resolver is no longer used.

### 2.5 MODIFY: src/embedding/requirement.ts

The `QueryBackend` type and normalization logic must be updated:

```typescript
// Change type to include openrouter:
export type QueryBackend = 'gemini' | 'ollama' | 'openrouter';

// Update normalizeBackend: map all three to their canonical form.
// 'gemini' maps to 'openrouter' for backward compat (old indexes recorded 'gemini').
function normalizeBackend(raw: string): QueryBackend | null {
  if (raw === 'openrouter' || raw === 'gemini') return 'openrouter';
  if (raw === 'ollama') return 'ollama';
  return null;
}

// Update defaultModelFor:
function defaultModelFor(backend: QueryBackend): string {
  if (backend === 'openrouter') return DEFAULT_OPENROUTER_EMBED_MODEL;
  return DEFAULT_OLLAMA_EMBED_MODEL;
}
```

Add import of `DEFAULT_OPENROUTER_EMBED_MODEL` from constants.

### 2.6 MODIFY: src/embedding/QueryEmbedder.ts

Replace the entire file. The embedder must support three backends for backward compat
(indexes built before migration may be on gemini or ollama), but default to OpenRouter.

```typescript
import { getConfig } from '../config.js';
import { SearchError, ErrorCode } from '../errors/codes.js';
import {
  DEFAULT_BACKEND,
  DEFAULT_GEMINI_EMBED_MODEL,
  DEFAULT_OLLAMA_EMBED_MODEL,
  DEFAULT_OPENROUTER_EMBED_MODEL,
} from '../constants.js';
import {
  describeRequirement,
  type EmbedRequirement,
  type QueryBackend,
} from './requirement.js';

export type EmbedderBackend = QueryBackend;

export interface EmbedResult {
  vector: number[];
  backend: EmbedderBackend;
  model: string;
}

export class QueryEmbedder {
  constructor(private readonly cfg = getConfig()) {}

  async embed(query: string, requirement?: EmbedRequirement): Promise<EmbedResult> {
    const backend: QueryBackend = requirement?.backend ?? DEFAULT_BACKEND;
    const model =
      requirement?.model ??
      (backend === 'openrouter'
        ? DEFAULT_OPENROUTER_EMBED_MODEL
        : backend === 'gemini'
          ? DEFAULT_GEMINI_EMBED_MODEL
          : DEFAULT_OLLAMA_EMBED_MODEL);

    let vector: number[] | null;
    try {
      if (backend === 'openrouter' || backend === 'gemini') {
        // 'gemini' here means old index - use OpenRouter to produce the vector.
        // This only works if the index used google/gemini-embedding-2 via OpenRouter
        // (same model, same vectors). If the model differs, the dimension check below catches it.
        vector = await this.embedViaOpenRouter(query, model);
      } else {
        vector = await this.embedViaOllama(query, model);
      }
    } catch (err) {
      throw new SearchError(
        ErrorCode.EMBEDDING_BACKEND_UNAVAILABLE,
        `Query vectorization failed on "${backend}" (model "${model}"): ` +
          `${err instanceof Error ? err.message : String(err)}. ` +
          'No other backend was tried.',
        { backend, model },
      );
    }

    if (!vector || vector.length === 0) {
      throw new SearchError(
        ErrorCode.EMBEDDING_BACKEND_UNAVAILABLE,
        `Backend "${backend}" (model "${model}") returned an empty query vector.`,
        { backend, model },
      );
    }

    if (requirement && vector.length !== requirement.vectorDim) {
      throw new SearchError(
        ErrorCode.EMBEDDING_BACKEND_UNAVAILABLE,
        `Query vector has ${vector.length} dimensions but the index requires ${requirement.vectorDim} ` +
          `(${describeRequirement(requirement)}). Refusing to search an incompatible vector space.`,
        { backend, model, produced_dim: vector.length, required_dim: requirement.vectorDim },
      );
    }

    return { vector, backend, model };
  }

  private async embedViaOpenRouter(query: string, model: string): Promise<number[] | null> {
    const apiKey = this.cfg.openrouterApiKey;
    if (!apiKey) {
      throw new Error('no OpenRouter API key (set OPENROUTER_API_KEY or create ~/.config/agent-forge/openrouter.key)');
    }
    const baseUrl = this.cfg.openrouterBaseUrl.replace(/\/+$/, '');
    const res = await fetch(`${baseUrl}/embeddings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
        'HTTP-Referer': 'https://github.com/agent-forge',
        'X-Title': 'Agent Forge Local Memory Search',
      },
      body: JSON.stringify({ model, input: [query] }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`OpenRouter embed failed HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const json = (await res.json()) as { data?: { embedding: number[]; index: number }[] };
    const vec = json.data?.[0]?.embedding;
    return Array.isArray(vec) && vec.length > 0 ? vec : null;
  }

  private async embedViaOllama(query: string, model: string): Promise<number[] | null> {
    // Kept for backward compat with indexes built on Ollama.
    // If user has no Ollama running, this will fail and surface as EMBEDDING_BACKEND_UNAVAILABLE.
    const ollamaUrl = process.env['OLLAMA_BASE_URL'] ?? 'http://127.0.0.1:11434';
    const res = await fetch(`${ollamaUrl}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: [query] }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Ollama embed failed HTTP ${res.status}`);
    const json = (await res.json()) as { embeddings?: number[][] };
    const vec = json.embeddings?.[0];
    return Array.isArray(vec) && vec.length > 0 ? vec : null;
  }

  async probe(): Promise<{ available: boolean; backend?: EmbedderBackend }> {
    try {
      const vec = await this.embedViaOpenRouter('health probe', DEFAULT_OPENROUTER_EMBED_MODEL);
      if (vec) return { available: true, backend: 'openrouter' };
    } catch {
      // Reported as unavailable below.
    }
    return { available: false };
  }
}
```

### 2.7 MODIFY: src/search/reranker.ts

**This is the most important change in local-memory-search.**

Replace the entire file. The old implementation called Ollama `/api/generate` with a text prompt
and parsed JSON from the LLM output. The new implementation uses the OpenRouter `/rerank`
endpoint which is a proper cross-encoder API (Cohere-compatible format).

**OpenRouter /rerank API contract:**

```
POST https://openrouter.ai/api/v1/rerank
Authorization: Bearer <OPENROUTER_API_KEY>
Content-Type: application/json

Request body:
{
  "model": "qwen/qwen3-reranker-8b",
  "query": "how does authentication work",
  "documents": [
    "function authenticate(token) { ... }",   // index 0
    "class UserRepository { ... }",           // index 1
    ...
  ],
  "top_n": 20   // optional, max results to return
}

Response body:
{
  "results": [
    { "index": 2, "relevance_score": 0.98 },
    { "index": 0, "relevance_score": 0.87 },
    ...
  ]
}
```

New `reranker.ts` implementation:

```typescript
import { getConfig } from '../config.js';
import type { ScoredResult } from './types.js';

/**
 * Cross-encoder re-rank via OpenRouter /rerank endpoint (qwen/qwen3-reranker-8b).
 *
 * Takes the top-N candidates (<=20) and sends them to the /rerank endpoint.
 * Each document is the chunk's text snippet. Returns sorted results with highest
 * relevance_score first. If the API is unreachable or returns an error, returns
 * `applied: false` and the original order -  the caller emits the `rerank_unavailable` warning.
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
```

> IMPORTANT: The `parseOrder` function and `extractArray` function in the old `reranker.ts`
> are no longer needed and should NOT be carried over.
> However, `parseOrder` IS exported and IS tested in `tests/reranker.test.ts`.
> Delete or update `tests/reranker.test.ts` accordingly - the test is now irrelevant
> since we no longer parse JSON from LLM output.

---

## Verification Steps

After all changes:

### 1. TypeScript compilation
```bash
cd servers/local-memory-indexer && npm run build
cd servers/local-memory-search && npm run build
```

Both must compile with zero errors.

### 2. Tests
```bash
cd servers/local-memory-indexer && npm test
cd servers/local-memory-search && npm test
```

The `tests/reranker.test.ts` in local-memory-search tests `parseOrder` which is now gone.
Update or delete that test file.

### 3. Grep check - no remaining Ollama/Gemini API references
```bash
grep -r "ollamaBaseUrl\|geminiApiKey\|api/generate\|api/tags\|google_api_key\|GEMINI_API_KEY\|GeminiBackend\|OllamaBackend\|GraniteEnricher" \
  servers/local-memory-indexer/src \
  servers/local-memory-search/src
```
Must return empty.

### 4. Grep check - imports are consistent
```bash
grep -r "resolveBackendChoice\|DEFAULT_GEMINI_MAX\|DEFAULT_OLLAMA_EMBED_MODEL\|DEFAULT_GEMINI_EMBED_MODEL\|DEFAULT_BATCH_SIZE_OLLAMA\|DEFAULT_BATCH_SIZE_GEMINI" \
  servers/local-memory-indexer/src \
  servers/local-memory-search/src
```
Must return empty (these constants were removed).

---

## Notes on Backward Compatibility

- Existing indexes built with `gemini` backend and `google/gemini-embedding-2` model (dim 3072)
  can still be **searched** because `normalizeBackend('gemini') => 'openrouter'` and the
  QueryEmbedder falls through to `embedViaOpenRouter`. However, this only works if the user
  re-indexes with the same embedding model. The indexer will reject re-using an existing
  gemini-backend index with `qwen/qwen3-embedding-8b` (different dimensions: 3072 vs 4096).
  Users with existing indexes must run `delete_project_index` then re-index.

- Indexes built with Ollama backend (dim 2560) can still be searched via `embedViaOllama`
  fallback in QueryEmbedder, but only if Ollama is running. This is intentional -  users who
  already have Ollama indexes are not broken, they just need to re-index to get OpenRouter.
