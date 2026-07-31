# 📇 Local Memory Indexer (Spec 08.1)

The **write-only producer** half of the local agent-memory system. It discovers
project files, AST/semantic-chunks them, enriches metadata, and embeds vectors
into LanceDB for retrieval by the companion **`local-memory-search`** server
(Spec 08.2).

Indexing is **fire-and-forget**: `start_indexing` returns immediately with a
`run_id`; poll `get_indexing_status` for progress. Runs are resumable across
process restarts via a SQLite checkpoint queue.

## ✨ Design Highlights

- **Two-phase pipeline** — Phase 1 (*discovery*) scans files, fingerprints
  changes, and enqueues chunks in SQLite. Phase 2 (*embedding*) batches vectors
  into LanceDB. Either phase can run alone.
- **Per-project isolation** — each `project_path` gets its own LanceDB +
  SQLite data directory under a shared data root. No cross-project federation.
- **Incremental by default** — content fingerprints skip unchanged files unless
  `force=true`.
- **AST-aware chunking** — Tree-sitter for code; semantic chunking for docs
  (Markdown, PDF, DOCX).
- **Concurrency lock** — only one active run per project; duplicate
  `start_indexing` calls return the existing `run_id`.
- **Graceful pause** — `pause_indexing` finishes the current embedding batch,
  checkpoints state, and allows resumption via `start_indexing`.

## 🛡️ Security

This server reads files under the requested `project_path` and writes index
data to the local data root. It never executes project code. Only use it on
projects you trust and only with absolute paths you control.

## 🧰 Available Tools (6)

| Tool | Purpose |
|---|---|
| `start_indexing` | Start a discovery and/or embedding run for a project. Returns `run_id` immediately. |
| `get_indexing_status` | Poll progress, ETA, chunk counts, and warnings for a run. |
| `pause_indexing` | Gracefully pause Phase 2 embedding; checkpoint in SQLite. |
| `resume_indexing` | Resume paused Phase 2 embedding from a SQLite checkpoint. |
| `doctor_index` | Diagnose SQLite/LanceDB/FTS/fingerprint consistency and optionally repair safe issues. |
| `delete_project_index` | Delete all index data (SQLite + LanceDB) for a project. |

### `start_indexing`

| Parameter | Type | Default | Description |
|---|---|---|---|
| `project_path` | string | *(required)* | Absolute path to the project root. |
| `phases` | string[] | `["discovery","embedding"]` | Run `"discovery"` only, `"embedding"` only, or both. |
| `force` | boolean | `false` | Re-index all files; ignore change fingerprints. |
| `include_globs` | string[] | — | Glob allowlist; index only matching paths (e.g. `["src/**/*.ts"]`). |
| `exclude_globs` | string[] | — | Extra globs to exclude beyond built-in defaults. |
| `max_file_size_kb` | integer | `512` | Skip files larger than this (KB). |
| `batch_size` | integer | `15` | Phase 2 embedding batch size (default 15 for Gemini, 20 for Ollama). |
| `enrich` | boolean | `true` | Generate chunk summary + tags via LLM before embedding. Requires Ollama; the run is refused if the model is unreachable, so pass `false` to index without it. |
| `backend` | enum | `"gemini"` | Embedding backend: `"gemini"` or `"ollama"` (`"auto"` is a deprecated alias for `"gemini"`). No automatic fallback — see below. |
| `confirm_backend` | boolean | `false` | Required (`true`) to run any backend other than `"gemini"`. |
| `priority` | enum | `"background"` | Embedding queue priority: `"user_focus"`, `"recent"`, or `"background"`. |

#### Backend selection

Embeddings come from Gemini (`gemini-embedding-2`) by default. There is **no fallback chain**:

- If Gemini is unavailable for any reason, `start_indexing` fails immediately with
  `EMBEDDING_BACKEND_UNAVAILABLE` and nothing is started. It never substitutes a local
  model, because vectors from a different model are not comparable to the ones already
  in the index.
- Ollama (`qwen3-embedding:4b`) must be requested explicitly *and* confirmed:
  call with `backend: "ollama"`, relay the returned `needs_confirmation` details to the
  user, then re-invoke with `confirm_backend: true`.
- Requesting a backend that disagrees with the existing index fails with
  `BACKEND_INDEX_MISMATCH`. Confirmation does not override this — run
  `delete_project_index` first, then re-index.

Because indexing is **incremental**, the backend and model that produced a project's
vectors are recorded in the `index_meta` table, and every subsequent run is validated
against them — twice: once before starting (backend name), and again after probing the
live backend (actual model and vector dimension), which catches a change *within* one
provider such as a different `EMBED_DIMENSION`. Nothing is written until both pass.

Read the current provenance any time via `get_indexing_status` → `index_provenance`
(`embed_backend`, `embed_model`, `vector_dim`), so a backend can be chosen up front
rather than learned from a rejection.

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
| `auto_fix` | boolean | `false` | Auto-repair safe issues: schema drift, stale chunks, FTS, queue errors. |

### `delete_project_index`

| Parameter | Type | Description |
|---|---|---|
| `project_path` | string | *(required)* Absolute project root whose index to delete. |

## 🤖 Model Stack & Strategy

- **Embedding Model**: `gemini-embedding-2` via Google Gemini API (`backend="gemini"`) or OpenRouter (`backend="openrouter"`, model `google/gemini-embedding-2`). Key loaded from `GEMINI_API_KEY`/`GOOGLE_API_KEY` or `OPENROUTER_API_KEY`/`OPENAI_API_KEY`.
- **Opt-in Local Model**: `qwen3-embedding:4b` via Ollama (`backend="ollama"`). Not a fallback — see [Backend selection](#backend-selection).
- **Chunk Enrichment**: `granite4.1:3b` via Ollama.

> [!IMPORTANT]
> The search server must use the **same embedding model** that produced the index. Vector spaces are model-specific; switching models requires re-indexing. The model that produced each project's index is recorded in `index_meta` and enforced on every run.

> [!WARNING]
> An API key is required for cloud backends (`gemini` or `openrouter`). Without one, `start_indexing` fails with `EMBEDDING_BACKEND_UNAVAILABLE` — it does **not** quietly index with a local model instead.

## 🚀 Installation & Configuration

Gemini / OpenRouter needs an API key. For Gemini direct, put it in `~/.config/agent-forge/gemini.key` (`chmod 600`) or set `GEMINI_API_KEY`. For OpenRouter, put it in `~/.config/agent-forge/openrouter.key` (`chmod 600`) or set `OPENROUTER_API_KEY`. Shared with the search server.

Ollama is needed for chunk enrichment, and for the opt-in local embedding backend:
```bash
ollama pull granite4.1:3b   # required when enrich=true (the default)
ollama pull qwen3-embedding:4b   # only for backend="ollama"
```

With `enrich=true` (the default), an unreachable enrichment model fails the run with
`ENRICHMENT_BACKEND_UNAVAILABLE` rather than producing an index with empty summaries
and tags. Pass `enrich=false` to index without them.

Typical workflow:
```
start_indexing(project_path: "/abs/path/to/project")
  → get_indexing_status(project_path: "/abs/path/to/project")   # poll until completed
  → configure local-memory-search and query the index
```

## 🔋 Environment Variables

| Variable | Default | Description |
|---|---|---|
| `LOCAL_VECTOR_SEARCH_DATA_ROOT` | `~/.agent-forge/local-memory-search` | Shared data root (must match the search server). |
| `LOCAL_VECTOR_SEARCH_DEFAULT_PROJECT` | `process.cwd()` | Default `project_path` when omitted by downstream tools. |
| `EMBED_MODEL` | *(per-backend default)* | Model override. Defaults: `gemini-embedding-2` (Gemini), `google/gemini-embedding-2` (OpenRouter), `qwen3-embedding:4b` (Ollama). |
| `EMBED_DIMENSION` | *(auto)* | Optional vector dimension override for Gemini (e.g. `3072`, `1536`, `768`). |
| `GEMINI_API_KEY` / `GOOGLE_API_KEY` | — | Google API key. Takes precedence over any key file. |
| `OPENROUTER_API_KEY` / `OPENAI_API_KEY` | — | OpenRouter API key. Takes precedence over any key file. |
| `GEMINI_MAX_RPM` | `90` | Maximum Requests Per Minute for Gemini rate limiter. |
| `GEMINI_MAX_TPM` | `27000` | Maximum Tokens Per Minute for Gemini rate limiter. |
| `GOOGLE_API_KEY_FILE` | — | Explicit path to a key file. |
| *(key file)* | `~/.config/agent-forge/gemini.key` | Default key file, shared with the search server. Legacy `~/.google_api_key` is still read, but last. |
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Ollama base URL. |
| `ENRICH_MODEL` | `granite4.1:3b` | Chunk enrichment model override. |
| `MAX_FILE_SIZE_KB` | `512` | Default max file size for scanning. |

Indexed data layout per project:

```
$LOCAL_VECTOR_SEARCH_DATA_ROOT/<project-slug>/
  state.db      # SQLite: runs, queue, fingerprints, stats
  lancedb/      # LanceDB vector + FTS tables
```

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
