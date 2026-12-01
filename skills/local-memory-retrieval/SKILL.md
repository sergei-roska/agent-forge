---
name: local-memory-retrieval
description: >-
  Активируется при: semantic/"where is X handled" code questions over an indexed
  repo, hybrid or keyword search, call-graph/impact lookups (find_callers,
  find_callees, trace_path, get_import_graph), assembling LLM context packs,
  "code like this function", or checking index freshness before relying on
  retrieval. Предназначен для driving the read-only `local-memory-search` server
  (and, only when explicitly authorized, the write-side `local-memory-indexer`).
  НЕ активировать для: repos with no usable index (fall back to exact
  filesystem/grep search), destructive index rebuilds without authorization
  (→ the human operator), or Drupal-domain investigation skills that merely
  *consume* retrieval (→ query-performance-investigator, reference-blast-radius).
---

# Local Memory Retrieval

Retrieve code context from the local vector/keyword index instead of guessing or
grepping blindly. The **search** server is strictly read-only and cheap to call;
the **indexer** server writes, holds a cross-process lease, and calls a paid
embedding/rerank provider — treat it as an authorized, explicit action.

Load [`../_shared/mcp-lane-preflight.md`](../_shared/mcp-lane-preflight.md) before
any step that touches these servers, and follow its envelope mechanics
(`summary`, `data`, `warnings[]`, `error_code`) rather than inventing fields.

## Server and tool routing

| Need | Server | Tool |
| --- | --- | --- |
| Confirm a usable index exists | `local-memory-search` | `health_check`, `index_status` |
| Best-effort answer to a code question | `local-memory-search` | `search_hybrid` |
| Exact identifier / symbol string | `local-memory-search` | `search_keyword` |
| Conceptual "how do we …" intent | `local-memory-search` | `search_semantic` |
| Prompt-ready, budgeted excerpts | `local-memory-search` | `retrieve_context_pack` |
| Widen around a hit / read one chunk | `local-memory-search` | `read_chunk_neighbors`, `get_chunk` |
| "Code like this file/function" | `local-memory-search` | `search_similar` |
| Why did this rank here | `local-memory-search` | `explain_match` |
| Call graph, import edges, call chain | `local-memory-search` | `find_callers`, `find_callees`, `get_import_graph`, `trace_path` |
| Diagnose index inconsistency (read-only) | `local-memory-search` | `doctor_index` |
| Build / refresh / repair / delete index | `local-memory-indexer` | `start_indexing`, `get_indexing_status`, `pause_indexing`, `resume_indexing`, `doctor_index`, `delete_project_index` |

## Guardrails

- **Search is read-only.** It never writes LanceDB, never mutates SQLite, never
  creates storage. Call it freely. `delete_project_index` is *only* on the
  indexer and is destructive.
- **Never start or rebuild an index casually.** `start_indexing` writes, acquires
  a renewable writer lease, and sends chunk text to the configured external
  embedding/enrichment provider (cost + latency). `force=true` re-embeds
  everything. Require explicit human authorization before any indexer write, and
  prefer `index_status` first to see whether a refresh is even needed.
- **Verify freshness before trusting results.** Call `index_status` /
  `health_check` once up front. If there is no index, or the stale ratio is high,
  say so and fall back to exact filesystem/grep search — do not present stale
  retrieval as current truth.
- **Provenance is enforced, not assumed.** The query is encoded with the same
  model that built the index. If the semantic leg is skipped
  (`index_provenance_unknown` / `index_provenance_inferred` in `warnings[]`),
  rely on the keyword leg and report the limitation.
- **`chunk_id`s go stale after a re-index.** If `get_chunk` /
  `read_chunk_neighbors` returns `CHUNK_NOT_FOUND`, re-run the search for fresh
  ids instead of retrying the old id.
- **Read `warnings[]` and `error_code` literally.** Degrade gracefully (hybrid →
  keyword-only → SQLite fallback) and surface the warning; never turn a degraded
  or empty result into a confident answer.
- **Scope every call with an absolute `project_path`.** Retrieval is per-project
  and filtered by `schema_version`; there is no cross-project federation.

## Workflow

### 1. Establish freshness (once)

1. `health_check({ project_path, verbose: true })` — confirm LanceDB, the
   embedding backend, and `schema_version` are ready.
2. `index_status({ project_path })` — record indexed file/chunk counts and the
   stale ratio. If the index is missing or badly stale, stop and report; offer an
   authorized `start_indexing` rather than answering from a bad index.

### 2. Retrieve

1. Default to `search_hybrid` — it fuses vector ANN + BM25 with RRF, an
   identifier boost, and recency. Tune with `alpha` (`0` = keyword-only, `1` =
   semantic-only) and `filters` (`language`, `file_extensions`, `path_prefix`,
   `class_name`, `function_name`, `updated_after`, `tags`).
2. For an exact symbol or string, use `search_keyword`. For conceptual intent,
   `search_semantic`.
3. Keep `limit` modest (≤10) for orientation; paginate with `offset`. Use
   `summary_only: true` when you only need to know *which* files matter.
4. If a rank looks surprising, call `explain_match` for the vector / FTS /
   identifier / recency breakdown before drawing conclusions.

### 3. Pack context for a prompt

1. Use `retrieve_context_pack` to get token-budgeted excerpts. It **re-ranks by
   default** via `qwen/qwen3-reranker-8b` (OpenRouter `/rerank`); set
   `rerank: false` only when you must avoid the extra network call.
2. Set `max_chars` / `max_files` to the prompt budget, and
   `include_neighbors: true` (with `neighbor_hops` 0–3) when surrounding code
   matters.
3. Report `budget.used_chars` / `truncated` and any `rerank_unavailable` warning
   so the caller knows the pack was degraded.

### 4. Navigate and map

1. From a promising hit, widen with `read_chunk_neighbors` or fetch the whole
   chunk with `get_chunk` (`max_chars: 0` = no truncation).
2. Discover duplicated/similar logic with `search_similar` (needs a seed
   `file_path` that has a stored vector).
3. For structure, use the graph tools: `find_callers` / `find_callees`
   (`depth` ≤ 3), `get_import_graph`, and `trace_path` between two symbols. The
   graph traverses resolved node ids and calls-only edges; ambiguous short names
   are refused rather than guessed.

### 5. Answer

- Cite `file_path` + line ranges from the retrieved chunks; do not paraphrase
  code you did not retrieve.
- State coverage limits explicitly: no index, stale index, provenance-inferred
  semantic leg, rerank unavailable, or a truncated budget.
- When retrieval is insufficient, fall back to exact filesystem search and say
  that the index did not cover the question.

## Index (re)build policy — indexer side

Only with explicit authorization:

1. `get_indexing_status({ project_path })` before and during a run; a run is
   resumable (`pause_indexing` / `resume_indexing`).
2. `start_indexing({ project_path, force? })` — incremental by default; `force`
   re-embeds everything (cost). Confirm the provider/model expectation first.
3. `doctor_index({ project_path, auto_fix })` repairs schema/FTS/count drift
   under the same writer lease; re-check health after a repair.
4. `delete_project_index` is destructive and coordinated with the lease — never
   call it to "fix" a query result; it removes the whole project index.
