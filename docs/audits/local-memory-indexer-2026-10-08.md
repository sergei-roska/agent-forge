# Local Memory Indexer Audit

Date: 2026-10-08. Target: `servers/local-memory-indexer`, package version `0.1.19`.

The initial audit identified 18 actionable findings: 8 P1 and 10 P2. The highest risks were writes outside the configured data root, deletion of another project's index, concurrent indexing, stale searchable content, and silent vector truncation after a diagnostic request. The findings below preserve the original evidence and pre-fix source locations. Remediation is summarized separately.

P1 means fix before relying on the affected behavior in production. P2 means a functional defect that needs correction but has a narrower trigger or a manual recovery path. No P0 finding was established.

## Scope and evidence

Reviewed MCP registration and tool contracts, run coordination and locking, scanning and ignore rules, fingerprints, chunking and document extraction, graph storage, embedding and enrichment, SQLite migrations, LanceDB writes, and health repair. Adjacent search code was inspected to confirm how stale records and vector dimensions affect retrieval.

TypeScript validation passed using `node node_modules/typescript/bin/tsc --noEmit --incremental false` in the server directory. The normal pnpm command attempted dependency verification and encountered read-only installation locks; the direct compiler invocation completed without installing dependencies or writing build state.

The initial source was compiled into a disposable directory under `/tmp`. Probes used real SQLite and LanceDB storage exclusively there, fake embedding backends, and mocked HTTP responses. A valid generated PDF was checked with the installed parser's supported API and the server's actual extraction function. Independent lifecycle and discovery audits used source execution with in-memory repositories or filesystem mocks. Those mocks establish class behavior, rather than an end-to-end MCP session. The test suite was inspected during initial diagnosis and executed during remediation. Live provider behavior and a dependency vulnerability scan are outside this audit.

Selected observed results:

| Probe | Observed result |
| --- | --- |
| Status with unknown run and `project_path: ".."` | Returned `RUN_NOT_FOUND` after creating `state.db` outside the configured data root |
| Two paths that produce the same slug | Deleting project A removed project B's sentinel data |
| Two concurrent starts during preflight | Both returned `started`; two running rows existed in the lifecycle harness |
| Live run older than 600000 ms with a fresh update | Lock admitted another run and marked the first interrupted in the lifecycle harness |
| Diagnostic request before first embedding | Created a 3072-dimensional table; a 4096-dimensional input vector was stored with length 3072 |
| One failed embedding batch | Run status became `completed`, pending count was zero, and one chunk remained in `error` |
| Repeat discovery before parsing | Pending parse count changed from one to zero; no chunks existed |
| Edit and then delete an indexed file | Both old and new vectors remained; the deleted file retained its fingerprint |
| Repair SQLite schema version `0.9` | Reported `healthy: true` and schema fixed, while the stored version remained `0.9` |
| Valid PDF extraction | Installed parser extracted the expected text; server extraction returned an empty string |

## P1 findings

### F01 Status requests bypass path validation when a run ID is supplied

Sources: [getIndexingStatus.ts:24](../../servers/local-memory-indexer/src/tools/getIndexingStatus.ts), [RunCoordinator.ts:330](../../servers/local-memory-indexer/src/indexer/RunCoordinator.ts), [paths.ts:4](../../servers/local-memory-indexer/src/storage/paths.ts), [sqlite.ts:23](../../servers/local-memory-indexer/src/storage/sqlite.ts).

`get_indexing_status({run_id: "unknown", project_path: ".."})` skips `validateProjectPath` because validation is conditional on the absence of `run_id`. An unknown run leaves the caller's path in use. `slugify("..")` returns `".."`, and opening the database creates and migrates `<dataRoot>/../state.db` before checking whether the run exists.

The isolated real-tool probe confirmed a write outside the configured data root followed by `RUN_NOT_FOUND`. This permits a nominal status request to initialize or modify an unintended SQLite database. The demonstrated target is the parent of the configured root; arbitrary filesystem write access was not established.

Fix: validate every supplied path regardless of identifiers, enforce absolute canonical paths at coordinator/storage boundaries, and assert that the computed project directory remains inside the data root before opening storage.

### F02 Project slug collisions allow deletion of another project's index

Sources: [paths.ts:4](../../servers/local-memory-indexer/src/storage/paths.ts), [deleteProjectIndex.ts:32](../../servers/local-memory-indexer/src/tools/deleteProjectIndex.ts).

`/audit/a/b` and `/audit/a_b` produce the same slug. Repeated underscores, non-ASCII characters, and truncation at 128 characters introduce additional collisions. SQLite and LanceDB consequently share a physical directory even though logical records contain different `project_path` values.

Deletion recursively removes that directory without verifying stored ownership. A real-tool probe created only project B's data and deleted using project A's path; B's data disappeared. A caller need not have created A's index first. Shared vector schemas can also make otherwise unrelated projects interfere with each other's dimensions.

Fix: identify a project directory using a collision-resistant digest of its canonical path, optionally with a short readable prefix, and verify project ownership before destructive operations. Coordinate the directory format and migration with `local-memory-search`.

### F03 Concurrent starts pass the preflight window

Sources: [RunCoordinator.ts:96](../../servers/local-memory-indexer/src/indexer/RunCoordinator.ts), [RunCoordinator.ts:121](../../servers/local-memory-indexer/src/indexer/RunCoordinator.ts), [RunCoordinator.ts:153](../../servers/local-memory-indexer/src/indexer/RunCoordinator.ts), [ConcurrencyLock.ts:58](../../servers/local-memory-indexer/src/indexer/ConcurrencyLock.ts).

`tryAcquire` checks ownership but reserves nothing. `start` then awaits backend and enrichment checks before creating the run row and acquiring the memory lock. Two concurrent requests can both pass that check. The schema has no uniqueness constraint for an active project, and the MCP wrapper does not serialize calls.

The lifecycle harness returned two `started` results and two running rows. Both pipelines can select the same pending chunks, duplicate provider calls, and race over status and storage. Either pipeline's `finally` releases the project lock without checking which run owns it.

Fix: atomically reserve a persistent project lease before asynchronous work, release it on failed preflight, and require matching ownership for release. Cover multiple server processes as well as one process.

### F04 A live run loses its lock after ten minutes

Sources: [ConcurrencyLock.ts:38](../../servers/local-memory-indexer/src/indexer/ConcurrencyLock.ts), [ConcurrencyLock.ts:49](../../servers/local-memory-indexer/src/indexer/ConcurrencyLock.ts), [constants.ts:31](../../servers/local-memory-indexer/src/constants.ts).

Lock expiry uses `started_at` in both the local and persisted checks. It ignores ongoing progress and even expires a run still present in the current process's active map. After ten minutes, another start marks the original run interrupted and admits a new pipeline, while the original pipeline continues working.

The lifecycle harness reproduced this with an age of 600001 ms and a fresh `updated_at`. This is a separate trigger from F03 and affects sequential requests during long indexing jobs.

Fix: retain ownership while a local pipeline is alive and use renewable leases with heartbeat-based liveness across processes. Releases must identify the owning run.

### F05 Incremental indexing retains obsolete searchable records

Sources: [FingerprintDiffer.ts:44](../../servers/local-memory-indexer/src/indexer/scanner/FingerprintDiffer.ts), [FingerprintDiffer.ts:136](../../servers/local-memory-indexer/src/indexer/scanner/FingerprintDiffer.ts), [EmbedConsumer.ts:402](../../servers/local-memory-indexer/src/indexer/embedding/EmbedConsumer.ts), [GraphRepo.ts:68](../../servers/local-memory-indexer/src/storage/repositories/GraphRepo.ts).

Changed files mark old SQLite chunks `stale`, but no ordinary discovery or embedding step removes their LanceDB records. Chunk IDs depend on content, so the new upsert creates another vector rather than replacing the old vector. Deleted or renamed paths never enter the scanned-file loop and retain fingerprints, chunks, and graph records. Newly excluded files likewise remain indexed.

A real-storage probe indexed a function, changed it, and indexed again: LanceDB contained both versions. Removing the file and running an empty diff retained both vectors and the fingerprint. Search filters project and schema version, so SQLite's `stale` status does not exclude these old vectors.

`doctor_index(auto_fix: true)` offers separate cleanup for deleted files, but routine discovery does not invoke it and changed files still exist on disk.

Fix: persist obsolete chunk IDs and reconcile the affected file across vector, queue, fingerprint, and graph storage. Preserve recoverability across partial failures. Distinguish actual deletion from an intentional partial scan before removing paths absent from a scan.

### F06 Unchanged fingerprints erase unfinished parse work

Sources: [FingerprintDiffer.ts:59](../../servers/local-memory-indexer/src/indexer/scanner/FingerprintDiffer.ts), [FingerprintDiffer.ts:92](../../servers/local-memory-indexer/src/indexer/scanner/FingerprintDiffer.ts), [FingerprintsRepo.ts:65](../../servers/local-memory-indexer/src/storage/repositories/FingerprintsRepo.ts), [RunCoordinator.ts:545](../../servers/local-memory-indexer/src/indexer/RunCoordinator.ts).

Both unchanged-content branches replace the stored status with `up_to_date` without checking whether parsing succeeded. Discovery always performs this diff before dispatching pending work.

If the process stops after fingerprinting but before chunking, or parsing fails once, the next ordinary run skips the unchanged file. The real-storage probe changed pending parse count from one to zero while the chunk queue stayed empty. Modification or `force=true` is needed to revisit it.

Fix: skip unchanged content only after successful parsing. Preserve pending and retryable error states, including retry counters, until the parser has durably committed its result.

### F07 Diagnostics create the wrong vector schema and permit silent truncation

Sources: [doctor.ts:486](../../servers/local-memory-indexer/src/health/doctor.ts), [lancedb.ts:23](../../servers/local-memory-indexer/src/storage/lancedb.ts), [lancedb.ts:69](../../servers/local-memory-indexer/src/storage/lancedb.ts), [backendGuard.ts:166](../../servers/local-memory-indexer/src/indexer/embedding/backendGuard.ts), [EmbedConsumer.ts:49](../../servers/local-memory-indexer/src/indexer/embedding/EmbedConsumer.ts).

The doctor's `openTable` calls the open-or-create helper even with `auto_fix: false`. On an unindexed project it creates an empty table using the obsolete default dimension 3072. The default OpenRouter model produces 4096 dimensions. The preflight guard ignores the dimension of an empty table when no provenance exists, and the consumer opens the existing table without comparing its schema dimension with the requested dimension.

In the real LanceDB probe, the guard accepted 4096 dimensions and the run completed successfully, but the stored vector length was 3072. Provenance was recorded from the 4096-dimensional backend rather than the actual stored schema. Adjacent search code uses the table dimension and rejects a query vector with a different length.

Fix: make diagnostics open existing tables without creating them, compare the physical vector schema even when a table has zero rows, and reject every write whose vector dimensions differ from the table. Apply any explicit empty-table replacement under the project lease.

### F08 Deletion does not coordinate with active indexing

Sources: [deleteProjectIndex.ts:35](../../servers/local-memory-indexer/src/tools/deleteProjectIndex.ts), [tools/index.ts:17](../../servers/local-memory-indexer/src/tools/index.ts), [RunCoordinator.ts:520](../../servers/local-memory-indexer/src/indexer/RunCoordinator.ts), [RunCoordinator.ts:582](../../servers/local-memory-indexer/src/indexer/RunCoordinator.ts).

The deletion tool has no coordinator dependency and performs recursive removal without checking running pipelines or pending preflight. A pipeline can still own SQLite and LanceDB handles when its storage is removed. Work can subsequently fail against removed storage or recreate parts of the index after deletion reports success.

This finding is established by the execution flow; the destructive concurrency scenario was not exercised against real running storage. A client-side status check alone cannot make deletion atomic with a new start.

Fix: serialize deletion under the same persistent project lease. Reject active work or stop and drain it, then close handles before removing storage. Prevent new starts until removal finishes.

## P2 findings

### F09 Failed embedding batches can still produce completed runs

Sources: [EmbedConsumer.ts:260](../../servers/local-memory-indexer/src/indexer/embedding/EmbedConsumer.ts), [EmbedConsumer.ts:327](../../servers/local-memory-indexer/src/indexer/embedding/EmbedConsumer.ts), [ChunksQueueRepo.ts:87](../../servers/local-memory-indexer/src/storage/repositories/ChunksQueueRepo.ts), [RunCoordinator.ts:278](../../servers/local-memory-indexer/src/indexer/RunCoordinator.ts).

A failed batch is marked `error` and excluded from future pending-batch reads. If fewer than three consecutive batches fail, the loop can exhaust pending work and mark the run `completed`. The real probe with one chunk and one simulated failure returned `completed`, zero pending, and one error. A later start reads only pending chunks; `resume_indexing` accepts only paused runs and does not reset error chunks. Existing resumability tests manually reset error rows using SQL.

Fix: implement bounded retry or an explicit recoverable failure state, include unresolved errors in completion decisions, and make recovery reset only eligible failures. Preserve prior run settings when resuming; the current implementation hardcodes `enrich: true` and batch size 100, which can prevent resumption of a run originally started with enrichment disabled.

### F10 Pause reports success during discovery without stopping the pipeline

Sources: [RunCoordinator.ts:221](../../servers/local-memory-indexer/src/indexer/RunCoordinator.ts), [RunCoordinator.ts:568](../../servers/local-memory-indexer/src/indexer/RunCoordinator.ts).

There is no active embedding consumer during discovery. The no-consumer branch returns `paused` without changing a discovery run's persisted state or recording pause intent. The pipeline later starts embedding without checking for that intent. The lifecycle harness observed `paused` in the response while the stored status remained `running`.

Fix: persist and honor pause intent between phases, or explicitly report that the current phase cannot be paused.

### F11 A pause request can remain unresolved after the consumer exits

Sources: [RunCoordinator.ts:236](../../servers/local-memory-indexer/src/indexer/RunCoordinator.ts), [EmbedConsumer.ts:175](../../servers/local-memory-indexer/src/indexer/embedding/EmbedConsumer.ts).

When pause is requested while LanceDB is opening, failure of that opening returns an interrupted consumer result without resolving pause waiters. `pause_indexing` can consequently remain pending after the indexing loop has exited. A lifecycle source harness confirmed consumer exit with an unresolved pause acknowledgement.

Fix: settle pause waiters in a consumer-wide `finally`, including startup failures, and return the real terminal run state.

### F12 PDF extraction uses an incompatible API and silently discards documents

Sources: [DocumentParser.ts:7](../../servers/local-memory-indexer/src/indexer/chunking/DocumentParser.ts), [DocumentParser.ts:11](../../servers/local-memory-indexer/src/indexer/chunking/DocumentParser.ts), [ChunkerDispatcher.ts:224](../../servers/local-memory-indexer/src/indexer/chunking/ChunkerDispatcher.ts).

The installed `pdf-parse` version exports an object containing the `PDFParse` class. The server treats that object as a callable function, catches the resulting exception, and returns an empty string. Dispatcher treats empty extracted text as a successful zero-chunk parse and marks the fingerprint parsed.

The same valid PDF produced the expected text through `new PDFParse({data}).getText()` and an empty string through the server's extraction function. Unchanged discovery then skips the document.

Fix: use the installed class API, release parser resources, and propagate extraction failure so the document remains retryable.

### F13 Code chunks silently drop content after the character limit

Sources: [AstChunker.ts:203](../../servers/local-memory-indexer/src/indexer/chunking/AstChunker.ts), [AstChunker.ts:246](../../servers/local-memory-indexer/src/indexer/chunking/AstChunker.ts).

The chunker selects a full line range, slices its text to 4000 characters, and advances past the entire range. The discarded suffix never receives a continuation chunk. The discovery harness indexed only 4000 characters from a 5000-character one-line input. Multi-line blocks over the same character limit have the same issue, while metadata still claims the whole selected line range.

Fix: split oversized ranges into additional chunks without discarding content, and derive source positions from the actual retained ranges.

### F14 Nested gitignore patterns change meaning when prefixed

Source: [FilterRules.ts:146](../../servers/local-memory-indexer/src/indexer/scanner/FilterRules.ts).

Nested rules are re-scoped by blindly prepending the directory. This corrupts negation and leading-slash anchoring, and changes recursive matching for slashless patterns. For `src/.gitignore` containing `*.generated.ts`, `!keep.generated.ts`, and `/root.ts`, the discovery harness included `src/sub/file.generated.ts`, excluded `src/keep.generated.ts`, and included `src/root.ts`.

Ignored content can therefore be indexed and sent to the configured external embedding/enrichment service, while explicitly restored files disappear from the index.

Fix: evaluate each ignore file against paths relative to its own directory while preserving Git rule ordering, negation, and anchoring.

### F15 Duplicate symbol names resolve to an arbitrary graph target

Source: [GraphRepo.ts:81](../../servers/local-memory-indexer/src/storage/repositories/GraphRepo.ts).

The resolver's comment promises unique-name matching, but its SQL uses `LIMIT 1` without checking uniqueness or qualified scope. Two methods named `run` cause an unresolved call edge to acquire whichever matching node appears first. The discovery harness reproduced that resolution.

Fix: resolve only an unambiguous candidate, or use qualified scope/import information. Preserve ambiguity when a correct target cannot be determined.

### F16 Semantic chunk positions can refer to nonexistent source lines

Sources: [SemanticChunker.ts:79](../../servers/local-memory-indexer/src/indexer/chunking/SemanticChunker.ts), [SemanticChunker.ts:99](../../servers/local-memory-indexer/src/indexer/chunking/SemanticChunker.ts).

Character splitting increments the line offset by the number of lines in each fragment, even when multiple fragments come from the same source line. A single 60-character line split with `maxChars: 20` produced chunks citing lines 1, 2, and 3. Paragraph separators containing more than two newlines are also counted as exactly two.

Fix: derive line positions from original character offsets and actual newline counts, retaining those offsets through trimming and splitting.

### F17 LanceDB text does not match the enriched text used for embedding

Sources: [EmbedConsumer.ts:39](../../servers/local-memory-indexer/src/indexer/embedding/EmbedConsumer.ts), [EmbedConsumer.ts:367](../../servers/local-memory-indexer/src/indexer/embedding/EmbedConsumer.ts), [EmbedConsumer.ts:380](../../servers/local-memory-indexer/src/indexer/embedding/EmbedConsumer.ts).

Enrichment writes `enriched_text` to SQLite but does not update the already-loaded batch objects. Embedding uses the current enrichment result, while `buildRecord` reads the old `chunk.enriched_text` value and falls back to raw code. On a first enriched run, the real-storage probe found summary metadata and enriched SQLite text, but LanceDB's `text` lacked the summary. FTS on `text` therefore omits the enrichment content; re-embedding can also persist an earlier enrichment string.

Fix: construct persisted `text` from the same current enrichment result used for embedding, with a single shared text-selection rule.

### F18 Doctor reports schema repairs that did not change the invalid version

Sources: [doctor.ts:114](../../servers/local-memory-indexer/src/health/doctor.ts), [doctor.ts:392](../../servers/local-memory-indexer/src/health/doctor.ts), [doctor.ts:92](../../servers/local-memory-indexer/src/health/doctor.ts).

Schema checks flag every SQLite version different from the current version. The repair handles only null, empty, and `unknown` versions. The caller nevertheless marks the schema issue fixed and removes it from remaining issues by name. The real probe left `schema_version: "0.9"` unchanged while returning `healthy: true` and a fixed schema check.

The same success accounting can hide incomplete sampled repairs: vector diagnostics retain only ten missing IDs for repair and stale-file diagnostics retain only twenty paths, then remove the whole issue by name without rechecking.

Fix: repair the exact supported mismatch or return it unresolved. Retain complete actionable identifiers separately from presentation samples, rerun relevant checks after repair, and derive health from the resulting state.

## Suggested correction order

1. Enforce path validation and data-root containment, replace colliding project directory names, and coordinate deletion with indexing ownership.
2. Implement atomic renewable leases and owner-specific release; include preflight in the protected interval.
3. Correct incremental replacement/removal, preserve unfinished parsing, and make failed embedding work recoverable with accurate completion status.
4. Prevent diagnostic schema creation and dimension mismatch, then correct PDF extraction and content truncation.
5. Correct pause completion, ignore semantics, graph ambiguity, source positions, enrichment persistence, and repair verification.

Regression coverage should exercise tool/coordinator boundaries in addition to isolated consumers: concurrent start, long live runs, status traversal, colliding paths, delete during work, edit/delete/partial scan reconciliation, interrupted discovery, failed embedding recovery, diagnostic-before-indexing, real PDF extraction, and post-repair health checks.

## Remediation

Scoped workers implemented the corrections; the lead reviewed actual changes and independent auditors examined the integrated flows. The companion [search audit](local-memory-search-2026-10-08.md) covers the consumer and shared compatibility contract.

| Findings | Implemented correction | Regression evidence |
| --- | --- | --- |
| F01, F02 | Validate supplied paths and containment; use SHA-256 project directories; verify legacy and hashed ownership without migration | `tests/storage/paths.security.test.ts`, `paths.identity.test.ts`, and search path tests |
| F03, F04, F08 | Reserve renewable cross-process leases before preflight; owner-specific release; serialize deletion and repair; fence mutations after awaits and within retries | `tests/indexer/runCoordinatorLease.test.ts`, concurrency tests, `leaseFences.test.ts` |
| F05, F06 | Preserve unfinished parse state; checkpoint obsolete rows; remove obsolete vectors before SQL cleanup; respect partial scans | `tests/scanner/fingerprint.test.ts`, `tests/incremental/` |
| F07 | Diagnostics only open existing LanceDB tables; physical dimensions are checked even for empty tables; embeddings reject malformed vectors | `tests/storage/vectorDimensions.test.ts`, backend guard and embedding tests |
| F09 | Unresolved failures interrupt completion; later starts retry failed chunks; paused runs retain original settings | Embedding resumability and lifecycle tests |
| F10, F11 | Persist discovery pause intent; pause at phase/batch boundaries; settle waiters on all terminal paths | Lifecycle, lease, and resumability tests |
| F12 | Use `PDFParse.getText()` and release parser resources; propagate extraction errors | `tests/chunking/documentParser.test.ts` |
| F13, F16 | Preserve oversized continuations and original source lines | AST and semantic tests; fragment persistence and shared neighbor tests |
| F14 | Evaluate each ignore file relative to its own directory with ancestor and negation rules | `tests/scanner/gitignore.test.ts` |
| F15 | Atomically replace per-file graph state; clear ambiguous automatic targets and recompute when uniqueness changes | Graph and graph replacement tests |
| F17 | Use the same current enriched text for vector input and persisted searchable text | Embedding resumability tests |
| F18 | Repair only supported issues, retain all actionable identifiers, and rerun checks before reporting success | Doctor tests including repairs beyond displayed samples |

Followup review also found and corrected ordinary-error persistence after premature lease release, stale outgoing graph edges after edits, missing internal fences during table creation and IVF rebuild, and legacy trailing-slash namespaces omitted by canonical queries.

The continuation fix exposed a further persistence defect: identical fragments with the same line range collided under the old chunk ID formula. Optional source-order fragment ordinals now distinguish those chunks and provide a sortable opaque ID; ordinary chunk IDs retain their previous format. Context ordering uses the same line-range and ID ordering as neighbor queries.

### Existing indexes

These changes prevent new defects; they do not reconstruct text already lost by an earlier parser or chunker. After restarting both servers, use an authorized `start_indexing` with `force=true` to rebuild affected content. A physical vector dimension or model mismatch requires explicit deletion and re-indexing. Ambiguous legacy ownership remains an explicit error requiring manual resolution; no directory is silently migrated or deleted.

### Final verification

Final typechecks, full suite counts, and build results are recorded in the companion search audit after integration. Tests use isolated temporary stores, real SQLite/LanceDB for integration, and fake or mocked providers. No live embedding calls or existing project index repairs were performed.
