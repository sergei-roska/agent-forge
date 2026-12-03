# 🧠 Local Memory Search (Spec 08.2)

The **read-only consumer** half of the local agent-memory system. It exposes the
agent's primary retrieval interface - hybrid search, context packs, chunk
navigation, and health diagnostics - over the LanceDB index produced by the
companion **`local-memory-indexer`** (Spec 08.1).

It runs in **strict read-only mode**: it never writes to LanceDB, never mutates
the SQLite state DB, and never creates index storage. Background indexing can
affect read latency; lock retries and fallback results surface that degradation.

## ✨ Features

- **Strict read-only enforcement** - LanceDB tables are wrapped in a Proxy that
  throws `READONLY_VIOLATION` on any mutating call; SQLite is opened
  `readonly` + `PRAGMA query_only = ON`.
- **Hybrid retrieval** - parallel vector ANN + BM25/FTS fused with Reciprocal
  Rank Fusion, an exact-identifier boost, recency boost, and relevance-gap
  filtering.
- **Graceful degradation** - available fallback results include a `warnings[]`
  array. The cascade is: lock -> brute-force ANN -> FTS ->
  SQLite `LIKE`; embedding down -> keyword-only (`alpha=0`); LanceDB missing ->
  SQLite fallback. Invalid requests and unreadable fallback storage can still
  return errors.
- **Per-project isolation** - every query is filtered by `project_path` **and**
  `schema_version`; no cross-project federation.
- **Agent-ready context packs** - token-budgeted excerpts with optional neighbor
  expansion and `qwen/qwen3-reranker-8b` cross-encoder re-ranking **on by default**
  (gracefully skipped with a warning when the endpoint/key is unavailable).
- **Index freshness** - cached readers are checked against the selected storage
  path and filesystem identity. Result keys include storage revisions;
  `cache_bust` reopens readers and invalidates the project's cached results.

## 🧰 Available Tools (15, read-only)

| Tool | Purpose |
|---|---|
| `search_hybrid` | Primary hybrid (vector + BM25/RRF) search. |
| `search_semantic` | Pure vector ANN search. |
| `search_keyword` | Pure BM25/FTS keyword search. |
| `retrieve_context_pack` | Token-budgeted context pack with neighbor expansion + cross-encoder re-rank (on by default). |
| `read_chunk_neighbors` | Adjacent chunks before/after a hit. |
| `get_chunk` | Fetch one chunk by stable `chunk_id`. |
| `search_similar` | Find chunks similar to a file/function via its stored vector. |
| `explain_match` | Score breakdown: vector, FTS, identifier boost, recency. |
| `health_check` | Readiness: LanceDB, embedding backend, FTS, `schema_version`. |
| `index_status` | Indexed file/chunk counts, freshness, stale ratio. |
| `doctor_index` | Diagnose schema/FTS/count inconsistencies (read-only; suggests actions). |
| `find_callers` | List symbols that call symbol_name (call-graph upstream). |
| `find_callees` | List symbols called by symbol_name (call-graph downstream). |
| `get_import_graph` | List import/dependency edges. Omit file_path for project-wide graph. |
| `trace_path` | Find call chain from source_symbol to target_symbol. |

> `delete_project_index` is **intentionally not exposed** - delete operations
> belong exclusively to the indexer process.

### Common search parameters

Most search tools (`search_hybrid`, `search_semantic`, `search_keyword`) accept:

| Parameter | Type | Default | Description |
|---|---|---|---|
| `project_path` | string | env default | Absolute path to the indexed project root. |
| `query` | string | *(required)* | Search text: identifiers, keywords, or natural language. |
| `limit` | integer | `10` | Max results (1-50). |
| `offset` | integer | `0` | Skip N results (pagination offset). |
| `max_chars` | integer | `800` | Truncate each chunk text in results. |
| `summary_only` | boolean | `false` | Return summaries only; omit chunk text. |
| `filters` | object | - | Pre-filter hits before ranking (see keys below). |
| `fields` | array of strings | - | Include only these chunk fields in response. |
| `exclude_fields` | array of strings | - | Omit these fields from the default set. |
| `recency_weight` | number | `0.1` | Recency boost weight. Use `0` to disable. |
| `gap_threshold` | number | `0.25` | Drop hits below this relevance-gap ratio. |
| `cache_bust` | boolean | `false` | Reopen storage readers and invalidate the project's result cache. |

`search_hybrid` additionally accepts:
- `alpha` (number, default `0.65`): RRF semantic weight (`0` = keyword-only, `1` = semantic-only).
- `rrf_k` (integer, default `60`): RRF k constant.

#### Metadata Filters (`filters` object)

The `filters` object is strictly validated. The supported keys (all optional) are:
- `language` (string): Language tag, e.g. `typescript`.
- `file_extensions` (array of strings): Extensions without dot, e.g. `["ts", "py"]`.
- `path_prefix` (string): Repo-relative path prefix.
- `updated_after` (string): ISO 8601 datetime; keep chunks newer than this.
- `tags` (array of strings): Match any listed tag.
- `class_name` (string): Exact class name.
- `function_name` (string): Exact function/method name.
- `last_commit_hash` (string): Exact git commit hash.

> [!NOTE]
> Keys like `file_path` and `chunk_kind` are NOT supported inside the `filters` object.

SQLite fallback applies supported metadata filters before ranking and limiting,
and excludes stale or superseded chunks. `last_commit_hash` returns no fallback
hits because the checkpoint queue does not store commit hashes. Path prefixes
and extensions are literal values, including `%` and `_` characters.

The data root must match the indexer. Both servers use a readable directory
prefix plus the SHA-256 digest of the canonical absolute project path. Verified
legacy directories retain their exact stored project namespace; ambiguous
ownership is rejected. Search never migrates or repairs that storage.

### Context & diagnostics highlights

- **`retrieve_context_pack`** - Excerpt pack for LLM prompts. Accepts:
  - `query` (string, required): Search query.
  - `project_path` (string, optional)
  - `max_files` (integer, default `8`): Max distinct files.
  - `max_chars` (integer, default `12000`): Total char budget for all excerpts.
  - `include_neighbors` (boolean, default `true`): Append adjacent chunks.
  - `neighbor_hops` (integer, default `1`): Expansion depth (0-3).
  - `rerank` (boolean, default `true`): Cross-encoder re-ranking via `qwen/qwen3-reranker-8b` using the OpenRouter `/rerank` endpoint. Set `false` to skip the extra network call; when the endpoint or API key is unavailable the pack still returns with a `rerank_unavailable` warning.
  - `truncate_strategy` (enum: `"middle" | "tail" | "head"`, default `"middle"`).
  - `filters` (object, optional): Pre-filter hits.
  - `alpha` (number, default `0.65`).
- **`read_chunk_neighbors`** - Load adjacent chunks before/after. Accepts:
  - `chunk_id` (string, required)
  - `project_path` (string, optional)
  - `before` (integer, default `2`, max 5)
  - `after` (integer, default `2`, max 5)
- **`get_chunk`** - Fetch a single chunk. Accepts:
  - `chunk_id` (string, required)
  - `project_path` (string, optional)
  - `fields` (array of strings, optional)
  - `max_chars` (integer, default `0` = no truncation)
- **`search_similar`** - Vector similarity based on file/function vector. Accepts:
  - `file_path` (string, required): Repo-relative file path of seed chunk.
  - `project_path` (string, optional)
  - `function_name` (string, optional): Restrict seed to this function/method.
  - `limit` (integer, default `10`)
  - `filters` (object, optional)
  - `max_chars` (integer, default `800`)
- **`explain_match`** - Score breakdown for ranking. Accepts:
  - `query` (string, required)
  - `result_id` (string, required): `chunk_id` to explain.
  - `project_path` (string, optional)
  - `alpha` (number, default `0.65`)
  - `verbosity` (enum: `"compact" | "full"`, default `"compact"`)
- **`health_check`** - Check system readiness. Accepts:
  - `project_path` (string, optional)
  - `verbose` (boolean, default `false`): Include capabilities and diagnostics.
- **`index_status`** - Report counts. Accepts `project_path` (string, optional).
- **`doctor_index`** - Diagnose inconsistencies. Accepts `project_path` (string, optional) and `auto_fix` (boolean, default `false`, no-op here).

### Call Graph & Import Tools

- **`find_callers`** - List symbols calling the target symbol. Accepts:
  - `symbol_name` (string, required): Callee symbol to reverse-lookup.
  - `project_path` (string, optional)
  - `depth` (integer, default `1`, max 3): Hop depth.
- **`find_callees`** - List symbols called by target symbol. Accepts:
  - `symbol_name` (string, required): Caller symbol.
  - `project_path` (string, optional)
  - `depth` (integer, default `1`, max 3)
- **`get_import_graph`** - List import/dependency edges. Accepts:
  - `file_path` (string, optional): Repo-relative path; omit for project-wide.
  - `project_path` (string, optional)
- **`trace_path`** - Find call chain between symbols. Accepts:
  - `source_symbol` (string, required): Start symbol name or qualified path.
  - `target_symbol` (string, required): End symbol name or qualified path.
  - `project_path` (string, optional)

## 🤖 Model Stack & Strategy

- **Query Embedding Model**: `qwen/qwen3-embedding-8b` (4096 dimensions) via OpenRouter by default. For legacy indexes, the encoder matches the index provenance or vector dimension (see below).
- **Query-Time Re-ranking**: `qwen/qwen3-reranker-8b` via OpenRouter `/rerank`.

> [!IMPORTANT]
> The query MUST be encoded with the same model that produced the index - vector spaces are model-specific. This is enforced, not assumed.

### How the query encoder is chosen

The index declares it. The indexer records the backend, model, and dimension it used
in the `index_meta` table of the shared SQLite state DB, and the search server reads
that row before encoding a query. There is **no fallback chain**:

- Provenance says `openrouter` (4096D vector space) -> the query is encoded via OpenRouter (`qwen/qwen3-embedding-8b`).
- Provenance says `gemini` (3072D vector space) -> the query is encoded via OpenRouter legacy Gemini endpoint (`google/gemini-embedding-2`).
- Provenance says `ollama` (2560D vector space) -> the query is encoded via legacy local Ollama (`qwen3-embedding:4b`).
- No `index_meta` row (index built before provenance tracking) -> the encoder is
  inferred from the LanceDB vector dimension (4096 -> OpenRouter, 3072 -> Gemini, 2560 -> Ollama) and an
  `index_provenance_inferred` warning is returned. Re-run `start_indexing` to
  record it properly.
- Neither available -> the semantic leg is skipped with `index_provenance_unknown`
  rather than guessing an encoder.

Every produced query vector is checked against the index's dimension; a mismatch
fails the semantic leg instead of returning meaningless nearest neighbours.

## 🚀 Installation & Configuration

OpenRouter requires an API key. On Ubuntu, store it in the keyring for both local-memory servers:

```bash
secret-tool store --label='agent-forge OpenRouter API key' application agent-forge credential openrouter-api-key
```

Paste the key at the prompt. Install `libsecret-tools` if `secret-tool` is missing. Environment variables take precedence over the keyring; existing key files remain available as fallbacks.

Re-ranking uses `qwen/qwen3-reranker-8b` via OpenRouter `/rerank`. Local Ollama is only needed if querying a legacy Ollama-built index.

Index a project first via **`local-memory-indexer`**, then query here.

## 🔋 Environment Variables

| Variable | Default | Description |
|---|---|---|
| `LOCAL_VECTOR_SEARCH_DATA_ROOT` | `~/.agent-forge/local-memory-search` | Shared data root (must match the indexer). |
| `LOCAL_VECTOR_SEARCH_DEFAULT_PROJECT` | `process.cwd()` | Default `project_path` when omitted. |
| `OPENROUTER_API_KEY` / `OPENAI_API_KEY` | - | OpenRouter API key. Takes precedence over key files. |
| `OPENROUTER_API_KEY_FILE` | - | Explicit path to a key file. |
| *(key file)* | `~/.config/agent-forge/openrouter.key` | Default key file, shared with the indexer. Fallbacks: `~/.config/agent-forge/openai.key`, `~/.openrouter_api_key`. |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | OpenRouter API base URL. |
| `EMBED_MODEL` | `qwen/qwen3-embedding-8b` | Query embedding model override. |
| `EMBED_DIMENSION` | *(from the index)* | Vector dimension override. Normally unnecessary - the index's own dimension is used. |
| `RERANK_MODEL` | `qwen/qwen3-reranker-8b` | Cross-encoder re-ranker model for `retrieve_context_pack`. |
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Ollama base URL (only used when querying legacy Ollama-built indexes). |

### Via npm (Recommended)

1. Install the servers globally:
   ```bash
   # Note: --allow-scripts is required to build native dependencies (SQLite, ONNX Runtime, etc.)
   npm install -g @local-memory/indexer @local-memory/search --allow-scripts=better-sqlite3,onnxruntime-node,sharp,protobufjs
   ```

2. Add the following to your MCP client configuration (e.g., `claude_desktop_config.json` or Cursor settings):

```json
{
  "mcpServers": {
    "local-memory-indexer": {
      "command": "npx",
      "args": [
        "-y",
        "@local-memory/indexer"
      ]
    },
    "local-memory-search": {
      "command": "npx",
      "args": [
        "-y",
        "@local-memory/search"
      ]
    }
  }
}
```

Both servers **must share the same** `LOCAL_VECTOR_SEARCH_DATA_ROOT`.

The frozen contract version is **1.0** (`server.manifest.json` ->
`contract_frozen`). Tool names, required params, and the envelope shape must not
change without a version bump.

## 🎬 Exploratory Demo Scenario

Follow this step-by-step developer journey to explore the retrieval, code-navigation, call-graph analysis, and system diagnostics features of the Local Memory Search server. This demo showcases how to discover patterns, inspect code structure, and assemble contextual bundles for LLMs.

### 1. Verification of System Readiness and Index Status

Before you start querying the codebase, let's verify that the local search server is ready and examine the metadata of your indexed project.

- **Tool:** `health_check`
  - **Parameters:**
    ```json
    {
      "project_path": "/absolute/path/to/your-project",
      "verbose": true
    }
    ```
  - **Insight:** You will receive a breakdown of system readiness, including status checks for LanceDB, the embedding models, and version constraints.

- **Tool:** `index_status`
  - **Parameters:**
    ```json
    {
      "project_path": "/absolute/path/to/your-project"
    }
    ```
  - **Insight:** This tool returns the volume of indexed code chunks, file counts, and indexing freshness, so you know exactly what is available for retrieval.

---

### 2. Exploring Code with Queries

Now, let's search the codebase using different strategies to find relevant sections.

- **Tool:** `search_keyword`
  - **Parameters:**
    ```json
    {
      "project_path": "/absolute/path/to/your-project",
      "query": "initializeDatabase"
    }
    ```
  - **Insight:** This performs a pure keyword search across the codebase using Full-Text Search (FTS). It is ideal for finding exact identifiers or function names.

- **Tool:** `search_semantic`
  - **Parameters:**
    ```json
    {
      "project_path": "/absolute/path/to/your-project",
      "query": "how do we handle database connections and errors?"
    }
    ```
  - **Insight:** This performs a vector-based semantic search. It captures conceptual intent, finding code blocks that relate to the topic even if they do not share the exact query keywords.

- **Tool:** `search_hybrid`
  - **Parameters:**
    ```json
    {
      "project_path": "/absolute/path/to/your-project",
      "query": "database connection retry logic",
      "alpha": 0.65
    }
    ```
  - **Insight:** The hybrid search fuses vector search and BM25 keywords using Reciprocal Rank Fusion (RRF). It provides the best of both worlds by prioritizing exact matches while matching semantic concepts.

- **Tool:** `explain_match`
  - **Parameters:**
    ```json
    {
      "project_path": "/absolute/path/to/your-project",
      "query": "database connection retry logic",
      "result_id": "CHUNKS_STABLE_ID"
    }
    ```
  - **Insight:** If you want to understand how a particular chunk got ranked, this tool breaks down the final score, showing the exact contributions from the vector match, FTS score, identifier boost, and recency boost.

---

### 3. Navigating and Deep-Diving into Code Chunks

Once you find a promising chunk, you can navigate surrounding code and search for structurally similar elements.

- **Tool:** `get_chunk`
  - **Parameters:**
    ```json
    {
      "project_path": "/absolute/path/to/your-project",
      "chunk_id": "CHUNKS_STABLE_ID"
    }
    ```
  - **Insight:** Retrieves a single code chunk in its entirety, bypassing length limits applied to standard search results.

- **Tool:** `read_chunk_neighbors`
  - **Parameters:**
    ```json
    {
      "project_path": "/absolute/path/to/your-project",
      "chunk_id": "CHUNKS_STABLE_ID",
      "before": 2,
      "after": 2
    }
    ```
  - **Insight:** Fetches neighboring chunks within the source file, allowing you to reconstruct the context before and after the matched code.

- **Tool:** `search_similar`
  - **Parameters:**
    ```json
    {
      "project_path": "/absolute/path/to/your-project",
      "file_path": "src/database/connection.ts",
      "function_name": "connect"
    }
    ```
  - **Insight:** Finds other chunks in the project that are structurally or semantically similar to this seed function, letting you discover patterns or duplicate logic elsewhere.

---

### 4. Mapping Call Graphs and Dependency Relations

Let's understand how different files and symbols interact by exploring the project's dependency structure and call flows.

- **Tool:** `get_import_graph`
  - **Parameters:**
    ```json
    {
      "project_path": "/absolute/path/to/your-project"
    }
    ```
  - **Insight:** Generates the project-wide import/dependency graph (or filters to a specific file), highlighting code-level relationships across the project.

- **Tool:** `find_callers`
  - **Parameters:**
    ```json
    {
      "project_path": "/absolute/path/to/your-project",
      "symbol_name": "connect",
      "depth": 2
    }
    ```
  - **Insight:** Traces which functions or methods call the target symbol up to a specified depth, helping you trace usage patterns.

- **Tool:** `find_callees`
  - **Parameters:**
    ```json
    {
      "project_path": "/absolute/path/to/your-project",
      "symbol_name": "connect",
      "depth": 2
    }
    ```
  - **Insight:** Traces the symbols that the target function calls, giving you an immediate view of its downstream dependencies.

- **Tool:** `trace_path`
  - **Parameters:**
    ```json
    {
      "project_path": "/absolute/path/to/your-project",
      "source_symbol": "main",
      "target_symbol": "connect"
    }
    ```
  - **Insight:** Attempts to find a direct call path from `source_symbol` to `target_symbol`, tracing a call chain across the code graph.

---

### 5. Assembling Context Packs and Validating Index Health

When you are ready to construct a prompt for an LLM or want to verify the consistency of the database, use these advanced tools.

- **Tool:** `retrieve_context_pack`
  - **Parameters:**
    ```json
    {
      "project_path": "/absolute/path/to/your-project",
      "query": "how do we handle database connections and errors?",
      "max_chars": 12000,
      "include_neighbors": true,
      "rerank": true
    }
    ```
  - **Insight:** Packs relevant snippets, expands them with neighboring lines, re-ranks them using the cross-encoder re-ranker, and structures them into a single token-budgeted prompt context block.

- **Tool:** `doctor_index`
  - **Parameters:**
    ```json
    {
      "project_path": "/absolute/path/to/your-project"
    }
    ```
  - **Insight:** Validates the search index, check-pointing consistency between SQLite database records, LanceDB vector storage, and FTS indexing, providing diagnostic suggestions if any anomalies are found.
