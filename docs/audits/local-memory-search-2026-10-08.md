# Local Memory Search Audit and Shared Compatibility

Date: 2026-10-08. Targets: `servers/local-memory-search` and its storage contract with `servers/local-memory-indexer`.

The audit and remediation cover retrieval, fallback filters, cached readers, context and neighbor assembly, graph traversal, diagnostics, and project identity. The indexer findings and initial isolated probes are documented in the [indexer audit](local-memory-indexer-2026-10-08.md).

## Findings and corrections

All entries describe verified defects in the initial or intermediate implementation. Severity reflects the established failure mode: P1 for stale storage generations and persisted content loss; P2 for narrower functional defects. This is a source and local integration audit, not a dependency vulnerability assessment.

| ID | Priority | Observed defect | Correction and evidence |
| --- | --- | --- | --- |
| S01 | P1 | Cached SQLite/Lance handles and result entries survived index deletion/recreation or storage selection changes | Validate current paths and inode identity; refresh Lance manifests; include revisions in result keys; invalidate project results on reopening and `cache_bust`. `tests/search/retrievalFreshness.test.ts`, shared compatibility tests |
| S02 | P2 | Both SQLite fallback routes dropped metadata filters | Apply supported filters before ranking/limiting; escape literal path/extension values; unsupported commit-hash filters return no queue hits. SQLite fallback and retrieval tests |
| S03 | P2 | Failed Lance counts became successful empty results; refresh errors escaped fallback | Surface warnings and use available SQLite retrieval; failed freshness probes bypass cache. Retrieval freshness tests |
| S04 | P2 | Neighbor interval heuristics and limit-before-order returned distant fragments | Use bounded before/after tuple queries ordered by line range and chunk ID; pending current queue hits can provide neighbors; stale queue rows remain excluded. Neighbor and Lance integration tests |
| S05 | P2 | Some truncation strategies exceeded the character budget; context included files without emitted excerpts | ASCII markers fit every budget; count actual emitted characters/files and preserve neighbor warnings. Projection/context pack tests |
| S06 | P2 | Graph traversal followed ambiguous short names, crossed node identities, and included import edges as calls | Scope joins by project, traverse resolved node IDs, require unambiguous roots, and use calls-only edges. `tests/graphTools.test.ts` |
| S07 | P2 | ASCII tokenization discarded non-Latin words; SQLite could not case-fold uppercase Cyrillic candidates | Preserve Unicode tokens; fold Unicode candidates in JavaScript after metadata scoping and before ranking/limit. Normalization and SQLite tests |
| S08 | P2 | An exhausted pagination offset dereferenced an empty page | Return a valid empty page with pagination metadata. `tests/tools.test.ts` |
| S09 | P2 | Diagnostics treated existing but unreadable storage as ready | Base availability on open/query probes; report unreadable stores and failed probes. `tests/diagnostics.test.ts`, `doctor.test.ts` |
| S10 | P2 | NULL/blank SQLite schema versions disappeared from diagnostics | Retain invalid markers and report schema mismatch. Doctor and SQLite tests |
| S11 | P2 | Obsolete SQLite rows leaked into fallback hits, chunk reads, neighbors, and readiness counts | Exclude stale/superseded rows and require current schema in those reads. SQLite and neighbor tests |
| S12 | P2 | Canonical caller paths did not match the exact stored legacy namespace | Shared read-only owner resolution retains a single raw namespace, including trailing slash; ambiguous ownership fails explicitly. Both path suites and shared compatibility tests |
| S13 | P2 | An open empty or filtered Lance table hid matching pending SQLite chunks | Hybrid/keyword retrieval uses filtered queue results when no matching vectors exist; semantic-only mode stays empty. Retrieval freshness tests |
| S14 | P2 | Metadata filters produced false schema exclusion warnings | Compare project-wide and current-schema counts independently of metadata filters. Retrieval freshness tests |
| S15 | P2 | Health probed the default model rather than the project's required backend/model/dimension | Resolve provenance plus physical dimensions and probe the same embedding path as retrieval; unknown models do not claim semantic capability. Mocked target-probe and diagnostics tests |
| S16 | P1 | Repeated same-line continuations collapsed to duplicate queue IDs; tied context chunks retained retrieval order | Add optional sortable fragment ordinals to opaque IDs and order context by file, line range, and ID. Fragment persistence and shared neighbor/context tests |

## Shared contract

- Both servers derive new directories from the canonical absolute project path using the same readable prefix and SHA-256 digest.
- Verified legacy storage retains its exact logical `project_path`. Hashing and writer leases use the canonical path. Ambiguous directories are preserved and rejected rather than guessed or migrated.
- The indexer records the embedding backend, model, and dimension. Writes check actual table dimensions, including empty tables. Search selects the recorded model and checks query vectors against the physical schema.
- Supported legacy model inference is explicit in warnings. Equal vector dimensions alone do not prove equal model provenance.
- Index replacement/removal is reconciled across vector, queue, fingerprint, and graph state. Search excludes obsolete queue rows and invalidates readers/results when storage changes.
- Search tools and search doctor remain read-only. Indexer repair and deletion acquire the same renewable writer lease as indexing.
- Oversized same-line chunks retain unique source-order identities through queue persistence, Lance writes, neighbors, and context assembly.

## Verification

Final integrated validation passed on 2026-10-08:

| Check | Result |
| --- | --- |
| Indexer full Vitest suite | 26 files, 168 tests passed |
| Search full Vitest suite | 18 files, 105 tests passed |
| Both TypeScript source checks | Passed with `--noEmit --incremental false` |
| Both TypeScript builds | Passed with `--incremental false`; generated `dist/` updated |
| Compiled stdio MCP initialize and `tools/list` | Passed: 6 indexer tools, 15 search tools |
| Scoped `git diff --check` | Passed |

The full suites used direct installed tools, avoiding pnpm dependency-install
verification against the read-only package store. Independent final audits
found no remaining actionable blocker within the reviewed scope. Stdio smoke
checks used temporary roots and invoked no provider APIs or tool handlers.

`tests/integration/indexerCompatibility.test.ts` runs actual indexer discovery, fingerprinting, chunking, embedding consumption, and reconciliation against real temporary SQLite/LanceDB. It covers shared paths/provenance/dimensions, updates and stale graph cleanup, cached readers after directory replacement, colliding legacy slugs, and a verified trailing-slash namespace. Providers are deterministic fakes; no HTTP is sent.

Additional regressions cover deferred lease loss during hashing, PDF parsing, vector deletion, table creation, doctor repair, and IVF rebuild. These establish mutation boundaries; they are not an end-to-end multi-process MCP stress test. Live provider availability, dependency vulnerabilities, and production-load performance remain outside the verified scope.

## Applying the fixes

Restart both MCP processes after rebuilding. Existing indexes affected by earlier content loss need authorized forced indexing. Incompatible physical dimensions/models require explicit index deletion and re-indexing; ambiguous legacy ownership requires manual resolution. This work did not modify existing user index data.

## Standalone release packaging

Prepared patch releases: `@local-memory/indexer@0.1.20` and
`@local-memory/search@1.0.19`. Source and standalone package/manifest versions
agree. The exporter uses the esbuild JavaScript API instead of a broken generated
CLI shim, declares the dynamically loaded `pdf-parse` and `mammoth` dependencies,
and generates portable npm-based MCP configuration examples.

Exact packed artifacts passed MCP initialize and tool enumeration with six
indexer tools and fifteen search tools. An indexer discovery-only smoke processed
a nested valid PDF plus root TypeScript/text files: three files, three chunks,
zero errors, and zero embeddings. SQLite contained the expected PDF text. The
smoke used installed external dependencies from the corresponding server; it
was not a fresh dependency installation. No provider APIs were called.

| Artifact | SHA-256 |
| --- | --- |
| `local-memory-indexer-0.1.20.tgz` | `1856a1af9bc95d176e431b4cc86059b5d94269d4fdfc5afc01af92f44e372646` |
| `local-memory-search-1.0.19.tgz` | `9ec109a9f01c21032cfb53f21e00906505c66c37e17b9f42d0043b9f05e014d8` |
