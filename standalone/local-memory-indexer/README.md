# 📇 Local Memory Indexer (Spec 08.1)

The **write-only producer** half of the local agent-memory system. It discovers
project files, AST/semantic-chunks them, enriches metadata, and embeds vectors
into LanceDB for retrieval by the companion **`local-memory-search`** server
(Spec 08.2).

Indexing is **fire-and-forget**: `start_indexing` returns immediately with a
`run_id`; poll `get_indexing_status` for progress. Runs are resumable across
process restarts via a SQLite checkpoint queue.

## ✨ Design Highlights

- **Two-phase pipeline** - Phase 1 (*discovery*) scans files, fingerprints
  changes, and enqueues chunks in SQLite. Phase 2 (*embedding*) batches vectors
  into LanceDB. Either phase can run alone.
- **Per-project isolation** - each `project_path` gets its own LanceDB +
  SQLite data directory under a shared data root. No cross-project federation.
- **Incremental by default** - content fingerprints skip unchanged files unless
  `force=true`. Unfinished parsing and embedding remain retryable; successfully
  replaced, deleted, or excluded content is removed from searchable storage.
- **Code-aware chunking** - language boundary heuristics for code and semantic
  chunking for docs (Markdown, PDF, DOCX), preserving oversized continuations.
- **Renewable project lease** - only one writer per project across processes,
  including preflight, repair, and deletion. Duplicate `start_indexing` calls
  return the existing owner; lease loss stops further writes.
- **Graceful pause** - `pause_indexing` finishes the current discovery phase or
  embedding batch, checkpoints state, and allows `resume_indexing` to restore
  the original settings.

## 🛡️ Security

This server reads files under the requested `project_path` and writes index
data to the local data root. It never executes project code. Only use it on
projects you trust and only with absolute paths you control.

## 🧰 Available Tools (6)

| Tool | Purpose |
|---|---|
| `start_indexing` | Start a discovery and/or embedding run for a project. Returns `run_id` immediately. |
| `get_indexing_status` | Poll progress, ETA, chunk counts, and warnings for a run. |
| `pause_indexing` | Pause at a discovery or embedding boundary; checkpoint in SQLite. |
| `resume_indexing` | Resume a paused run with its saved phase and settings. |
| `doctor_index` | Diagnose SQLite/LanceDB/FTS/fingerprint consistency and optionally repair safe issues. |
| `delete_project_index` | Delete all index data (SQLite + LanceDB) for a project. |

### `start_indexing`

| Parameter | Type | Default | Description |
|---|---|---|---|
| `project_path` | string | *(required)* | Absolute path to the project root. |
| `phases` | string[] | `["discovery","embedding"]` | Run `"discovery"` only, `"embedding"` only, or both. |
| `force` | boolean | `false` | Re-index all files; ignore change fingerprints. |
| `include_globs` | string[] | - | Glob allowlist; index only matching paths (e.g. `["src/**/*.ts"]`). |
| `exclude_globs` | string[] | - | Extra globs to exclude beyond built-in defaults. |
| `max_file_size_kb` | integer | `512` | Skip files larger than this (KB). |
| `batch_size` | integer | `20` | Phase 2 embedding batch size (default: 20). |
| `enrich` | boolean | `true` | Generate chunk summary + tags via LLM before embedding (`meta-llama/llama-3.2-3b-instruct:free`). The run is refused if the model is unreachable, so pass `false` to index without it. |
| `priority` | enum | `"background"` | Embedding queue priority: `"user_focus"`, `"recent"`, or `"background"`. |

#### Backend and provenance

Embeddings and chunk enrichments are powered exclusively by **OpenRouter**:

- **Embeddings**: `qwen/qwen3-embedding-8b` (4096 dimensions) via OpenRouter `/embeddings`.
- **Chunk Enrichment**: `meta-llama/llama-3.2-3b-instruct:free` via OpenRouter `/chat/completions`.
- If OpenRouter is unavailable (e.g. missing API key or network failure), `start_indexing` fails immediately with
  `EMBEDDING_BACKEND_UNAVAILABLE` or `ENRICHMENT_BACKEND_UNAVAILABLE`.
- Requesting an index whose existing metadata was built with an incompatible backend, model, or dimension
  fails with `BACKEND_INDEX_MISMATCH` to protect the vector space from corruption. Run `delete_project_index`
  first to wipe an old index before re-indexing with OpenRouter.

Because indexing is **incremental**, the backend, model, and vector dimension that produced a project's
vectors are recorded in the `index_meta` table, and every subsequent run is validated against them.

Read current provenance any time via `get_indexing_status` -> `index_provenance`
(`embed_backend`, `embed_model`, `vector_dim`).

### `get_indexing_status`

| Parameter | Type | Description |
|---|---|---|
| `run_id` | string | Specific `run_id` from `start_indexing`. |
| `project_path` | string | With `run_id` omitted: latest run for this project path. |

Provide at least one of `run_id` or `project_path`.

### `pause_indexing`

| Parameter | Type | Description |
|---|---|---|
| `run_id` | string | *(required)* `run_id` from `start_indexing`. |

### `resume_indexing`

| Parameter | Type | Description |
|---|---|---|
| `run_id` | string | *(required)* Paused `run_id` from `pause_indexing`. |
| `project_path` | string | Absolute project root; required after server restart if run not in memory. |

### `doctor_index`

| Parameter | Type | Default | Description |
|---|---|---|---|
| `project_path` | string | *(required)* | Absolute project root path. |
| `auto_fix` | boolean | `false` | Repair supported schema placeholders, stale chunks, FTS, and queue errors under the project lease; recheck remaining issues. |

Diagnostics do not create an empty LanceDB table. Unsupported schema versions
remain reported until re-indexing. Repair and deletion reject a project with an
active writer using `CONCURRENT_INDEXING_REJECTED`.

### `delete_project_index`

| Parameter | Type | Description |
|---|---|---|
| `project_path` | string | *(required)* Absolute project root whose index to delete. |

## 🤖 Model Stack & Strategy

- **Embedding Model**: `qwen/qwen3-embedding-8b` (4096 dimensions) via OpenRouter. The API key can be loaded from the Ubuntu keyring, environment variables, or a key file.
- **Chunk Enrichment**: `meta-llama/llama-3.2-3b-instruct:free` via OpenRouter.

> [!IMPORTANT]
> The search server must use the **same embedding model** that produced the index. Vector spaces are model-specific; switching models requires re-indexing. The model that produced each project's index is recorded in `index_meta` and enforced on every run.

> [!WARNING]
> An OpenRouter API key is required. Without one, `start_indexing` fails with `EMBEDDING_BACKEND_UNAVAILABLE`.

## 🚀 Installation & Configuration

OpenRouter requires an API key. On Ubuntu, store it in the keyring for both local-memory servers:

```bash
secret-tool store --label='agent-forge OpenRouter API key' application agent-forge credential openrouter-api-key
```

Paste the key at the prompt. Install `libsecret-tools` if `secret-tool` is missing. Environment variables take precedence over the keyring; existing key files remain available as fallbacks.

With `enrich=true` (the default), an unreachable enrichment model fails the run with
`ENRICHMENT_BACKEND_UNAVAILABLE` rather than producing an index with empty summaries
and tags. Pass `enrich=false` to index without them.

Typical workflow:
```
start_indexing(project_path: "/abs/path/to/project")
  -> get_indexing_status(project_path: "/abs/path/to/project")   # poll until completed
  -> configure local-memory-search and query the index
```

## 🔋 Environment Variables

| Variable | Default | Description |
|---|---|---|
| `LOCAL_VECTOR_SEARCH_DATA_ROOT` | `~/.agent-forge/local-memory-search` | Shared data root (must match the search server). |
| `LOCAL_VECTOR_SEARCH_DEFAULT_PROJECT` | `process.cwd()` | Default `project_path` when omitted by downstream tools. |
| `OPENROUTER_API_KEY` / `OPENAI_API_KEY` | - | OpenRouter API key. Takes precedence over key files. |
| `OPENROUTER_API_KEY_FILE` | - | Explicit path to a key file. |
| *(key file)* | `~/.config/agent-forge/openrouter.key` | Default key file, shared with the search server. Fallbacks: `~/.config/agent-forge/openai.key`, `~/.openrouter_api_key`. |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | OpenRouter API base URL. |
| `EMBED_MODEL` | `qwen/qwen3-embedding-8b` | Embedding model override. |
| `EMBED_DIMENSION` | `4096` | Optional vector dimension override. |
| `ENRICH_MODEL` | `meta-llama/llama-3.2-3b-instruct:free` | Chunk enrichment model override. |
| `ENRICH_CONCURRENCY` | `4` | Concurrent chunk enrichment requests. |
| `MAX_FILE_SIZE_KB` | `512` | Default max file size for scanning. |
| `SCAN_WORKERS` | *(auto)* | Discovery scan worker threads (default: half physical cores). |
| `HASH_CONCURRENCY` | *(auto)* | Fingerprint hashing concurrency (default: half physical cores). |

Indexed data layout per project:

```
$LOCAL_VECTOR_SEARCH_DATA_ROOT/
  .indexer-leases.sqlite  # Shared renewable writer leases
  <readable-prefix>-<sha256-of-canonical-project-path>/
    state.db    # SQLite: runs, queue, fingerprints, stats
    lancedb/    # LanceDB vector + FTS tables
```

Both servers use the same directory and logical project identity rules. A legacy
slug directory is reused only when SQLite proves that it belongs to one project
namespace. Its exact stored path, including a trailing slash, remains the query
identity. Ambiguous ownership is rejected; storage is not migrated implicitly.

An embedding run with unresolved chunk errors ends as `interrupted`, rather than
`completed`. A subsequent `start_indexing` retries those errors. Paused runs use
`resume_indexing`.

To recover content lost by older chunkers or document extraction, restart the
servers and run authorized indexing with `force=true`; unchanged fingerprints
otherwise retain the old chunks. Same-line continuation IDs now include a
sortable fragment ordinal. Treat all chunk IDs as opaque strings.

### Via npm (Recommended)

1. Install the server globally:
   ```bash
   # Note: --allow-scripts is required to build native dependencies (SQLite, ONNX Runtime, etc.)
   npm install -g @local-memory/indexer --allow-scripts=better-sqlite3,onnxruntime-node,sharp,protobufjs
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
       }
     }
   }
   ```

## 🎬 Exploratory Demo Scenario

Follow this step-by-step developer journey to explore how the server builds, monitors, pauses, resumes, validates, and cleans up local semantic indexes. You can execute these tools sequentially to experience the indexer's features in action.

### 1. Resetting with a Clean Slate

Before building a new index, let's ensure we are starting with a clean slate. We'll use the cleanup tool to remove any pre-existing index data for our project:

- **Tool:** `delete_project_index`
- **Parameters:**
  ```json
  {
    "project_path": "/absolute/path/to/your-project"
  }
  ```
- **Insight:** The server deletes both the LanceDB vector database and the SQLite checkpoint database under the project-specific data directory, freeing up storage and ensuring a clean environment.

### 2. Initializing the Indexing Pipeline

Now, let's start the indexing pipeline. The indexer works in two phases: *discovery* (scanning and parsing files) and *embedding* (generating and saving vectors). It operates asynchronously to keep your workflow unblocked:

- **Tool:** `start_indexing`
- **Parameters:**
  ```json
  {
    "project_path": "/absolute/path/to/your-project",
    "phases": ["discovery", "embedding"],
    "enrich": true
  }
  ```
- **Insight:** The tool immediately returns a unique `run_id` and the list of queued phases. Under the hood, the server initiates an AST-aware parser and starts enqueueing chunks for embedding.

### 3. Observing Real-Time Progress

Since indexing runs in the background, you can inspect the process state in real-time:

- **Tool:** `get_indexing_status`
- **Parameters:**
  ```json
  {
    "run_id": "YOUR_RUN_ID"
  }
  ```
- **Insight:** You will receive live metrics showing the number of files discovered, chunks generated, progress percentage, estimated time of arrival (ETA), and any warning flags.

### 4. Suspending the Run

If you are running a large indexing job and want to temporarily free up CPU or GPU resources, you can gracefully pause the embedding phase:

- **Tool:** `pause_indexing`
- **Parameters:**
  ```json
  {
    "run_id": "YOUR_RUN_ID"
  }
  ```
- **Insight:** The indexer stops processing new embedding batches and saves its exact progress state as a checkpoint in the SQLite queue database.

### 5. Resuming from Checkpoints

Once resources are free, you can pick up indexing exactly where it was suspended without starting over:

- **Tool:** `resume_indexing`
- **Parameters:**
  ```json
  {
    "run_id": "YOUR_RUN_ID",
    "project_path": "/absolute/path/to/your-project"
  }
  ```
- **Insight:** The server reads the SQLite checkpoint queue, matches it with the files already embedded, and resumes embedding the remaining chunks.

### 6. Diagnosing and Repairing Index Health

To ensure your index is healthy, consistent, and optimized, you can perform a self-diagnostic check:

- **Tool:** `doctor_index`
- **Parameters:**
  ```json
  {
    "project_path": "/absolute/path/to/your-project",
    "auto_fix": true
  }
  ```
- **Insight:** This runs checks against SQLite queue states, LanceDB vector collections, Full-Text Search (FTS) indexes, and file change fingerprints. Setting `auto_fix: true` lets the server automatically repair any safe issues (like minor database drift or stale entries).
