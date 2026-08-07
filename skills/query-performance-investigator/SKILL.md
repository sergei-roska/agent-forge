---
name: query-performance-investigator
description: >-
  Активируется при: slow route/View/cron/queue/batch/import/API, high DB cost, repeated
  query fingerprints, EXPLAIN plans, when profiler/query log/APM/slow-query/captured SQL
  evidence is available or must be assessed. Предназначен для concrete runtime query
  performance investigation (report-only). НЕ активировать для: repo-wide static
  EntityQuery pattern scans without runtime evidence (→ entity-query-analyzer), site-wide
  outage triage without DB-cost focus (→ incident-triage), or schema update authoring
  (→ update-hook-safety).
---

# Drupal Query Performance Investigator

Explain observed database cost without changing code, schema, configuration, caches, or data.

Load [`../_shared/mcp-lane-preflight.md`](../_shared/mcp-lane-preflight.md) before live
registry or schema verification in section 2.

## Guardrails

- Remain report-only. Do not edit code or configuration, add indexes, enable logging or profiling, clear caches, run updates, or mutate data.
- Require a concrete execution target and symptom. If entity-query-analyzer is available, use it for a repository-wide pattern scan. Otherwise keep this skill self-contained and perform only the bounded static ownership review needed for the target; do not make the companion skill a prerequisite.
- Establish the environment, Drupal and database versions, workload, user or permission context, cache state, and observation window before comparing measurements.
- Prefer evidence in this order: bounded runtime query trace, slow-query or APM record, configured profiler output, then static hypothesis. State the source for every measurement.
- Discover installed observability tooling. Do not mandate, install, enable, or reconfigure a profiler, logger, APM agent, or database option without explicit approval.
- Treat watchdog as error and event evidence only. It is not a query trace and usually has no database timings.
- Redact credentials, session identifiers, personal data, tokens, and sensitive SQL literals. Preserve parameter types and selectivity-relevant shapes when redacting.
- Do not reproduce a workload, send authenticated requests, run a queue or cron task, or execute a captured application query on a shared environment without explicit approval.
- Use local-memory-search only when an existing usable index is available. Do not start or rebuild an index. Call `index_status` first; `search_similar` requires a seed `file_path` with a stored vector. Exact filesystem and symbol search remain the fallback.
- There is no `drupal-db-ops` or `drupal-ops` server. Registry ownership tools live on `drupal-runtime-inspect`; static finders on `drupal-codebase-introspect`; ops tools on `drupal-operations-debug`.
- Use plain EXPLAIN only for an exact, read-only captured statement whose environment and identifiers are verified. It provides optimizer estimates, not proof of request-level cost.
- Treat EXPLAIN ANALYZE as query execution. Never run it without explicit approval, a safe read-only statement, bounded expected cost, and confirmation that the database engine supports the intended behavior.
- A timing printed by the mysql tool for an EXPLAIN statement measures that tool call or EXPLAIN operation, not the original application query.
- Never execute EXPLAIN on a mutating statement through a supposedly read-only workflow. Stop if the statement class or server protections are uncertain.
- Do not call repeated SQL an N+1 until frequency scales with an outer collection or repeated application boundary and the runtime trace maps it to the corresponding code path.
- Do not recommend an index solely because EXPLAIN reports a scan. Validate query semantics, cardinality, selectivity, existing indexes, write cost, and the dominant total cost first.

## Workflow

### 1. Fix the investigation contract

1. Record the exact route, command, queue, cron task, batch, import, API operation, or job.
2. Record the symptom and success metric, such as wall time, database time, query count, repeated fingerprint count, rows examined, or timeout rate.
3. Record environment, dataset scale, user and permission context, cache state, observation window, and whether the evidence came from one run or an aggregate.
4. Record available artifacts and their provenance: profiler export, query log, APM trace, slow-query record, captured SQL, stack trace, or static candidate.
5. Define allowed actions. Treat reproduction, new instrumentation, and SQL execution as separate approvals from reading existing evidence.

### 2. Resolve evidence coverage

1. Record each observability source in exactly one state:
   - not installed or not connected
   - present but not enabled or configured for the target
   - expected artifact absent or outside the observation window
   - capture present but failed to parse
   - captured with partial or degraded coverage
   - captured completely for the declared target and window
2. Preserve partial artifacts. Never turn an absent, failed, stale, or degraded capture into a clean performance result.
3. Resolve only the lanes required by missing evidence:
   - When existing artifacts and source are sufficient, do not run environment preflight. Leave bootstrap unestablished and state that live verification was unnecessary.
   - Before runtime route, service, or plugin ownership checks, run preflight probe 1: `drupal-operations-debug` `debug_environment_summary`. On failure, record the error text; retain artifact and source evidence, but mark runtime registry ownership unresolved. Read `summary`, `warnings[]`, and item-level fields — do not branch on invented error-code constants.
   - Before schema or plan inspection via the `mysql` MCP server (when connected and authorized), confirm database reachability separately. Bootstrap success does not prove SQL access; bootstrap failure does not discard captured SQL artifacts.
   - Establish HTTP serving separately only when an explicitly approved reproduction requires a serving site. Run preflight probe 2 (Bash `curl`) per the shared reference. A successful Drush call is not an HTTP-serving check.
4. Build this matrix:

| Evidence surface | Source | Available | Time window or run | Limitation |
| --- | --- | --- | --- | --- |
| Request or job wall time | observed artifact | yes/no | recorded | gap |
| Query count and DB time | profiler/APM/log | yes/no | recorded | gap |
| Repeated query fingerprints | query trace | yes/no | recorded | gap |
| Call stack or Drupal owner | trace plus source | yes/no | recorded | gap |
| Exact SQL and bindings | captured artifact | yes/no | recorded | gap |
| Schema and indexes | read-only database evidence | yes/no | current state | gap |
| Query plan | EXPLAIN | yes/no | current state | gap |

If no runtime query evidence exists, continue only as a static hypothesis review and say that runtime causality is unverified. Use entity-query-analyzer when it is available; otherwise document the bounded source-review procedure and runtime artifacts needed for confirmation.

### 3. Normalize and rank runtime evidence

1. Bound analysis to the target run or observation window before grouping queries.
2. Preserve the raw artifact. Work from a redacted copy when it contains sensitive literals.
3. Group statements by a documented fingerprint that normalizes literal values while preserving table names, joins, predicates, projection shape, ordering, grouping, and parameter types.
4. Record for each fingerprint:
   - execution count
   - total database time
   - median or representative time when available
   - maximum time when available
   - rows returned or examined when available
   - first and last occurrence
5. Rank both cumulative cost and single-call cost. A cheap query repeated hundreds of times and one slow query are different failure families.
6. Do not combine traces from different routes, users, cache states, or datasets without labeling the aggregation.

### 4. Map evidence to Drupal code

1. Use stack frames, profiler ownership, query comments, service or plugin identifiers, route definitions, and SQL table ownership to identify candidate Drupal code.
2. When bootstrap is available, use `drupal-runtime-inspect` `inspect_routes`, `inspect_services`, and `inspect_plugins` to map runtime identifiers. When bootstrap is unavailable, keep registry-dependent ownership unresolved without discarding source, artifact, or database evidence.
3. Use `drupal-codebase-introspect` finders and source inventory to locate custom controllers, plugins, services, hooks, preprocess functions, queue workers, and commands.
4. If local-memory-search is usable, inspect index_status, then use exact keyword search and symbol call paths. Otherwise use exact filesystem search.
5. Read the complete method and its callers. Identify the outer iteration, render callback, entity hydration, Views execution, access check, or cache miss that explains the measured frequency.
6. Record competing owners when dynamic query alters, decorators, storage handlers, or contributed code prevent unique attribution.

Do not assign a query to custom code from a table name or class category alone.

### 5. Confirm the failure family

Classify each leading suspect:

- Confirmed call amplification: runtime frequency maps to a repeated application boundary and grows with its item count.
- Confirmed slow single statement: one or few calls dominate database time.
- Oversized result or hydration: returned IDs, rows, or entities exceed the consumer's actual need.
- Redundant repeated work: identical query and inputs repeat within a scope that could safely reuse the result.
- Cache-related amplification: a verified cache miss or invalidation pattern causes repeated database work.
- Lock or concurrency candidate: wait evidence exists, but query-plan tuning alone is insufficient.
- Static hypothesis only: source pattern exists without runtime confirmation.
- Non-database bottleneck: wall time is not explained by captured database cost.

For N+1, record the outer item count, matching query count, fingerprint, and mapped call site. Similar counts without a mapped relationship remain a candidate.

### 6. Inspect schema and plan safely

Proceed only when the database is reachable and the exact suspect SQL is available.

1. Verify database engine and version. Verify that the mysql MCP server or discovered equivalent is read-only before relying on it.
2. Use read-only schema facts such as DESCRIBE, SHOW INDEX, and SHOW CREATE TABLE for every table central to the suspect plan.
3. Preserve the exact predicate and binding types from the captured query. If safe literal substitution would change selectivity or semantics, stop and report that the plan cannot be reproduced faithfully.
4. Run plain EXPLAIN on the captured SELECT when authorized by the investigation scope.
5. Record access type, chosen and possible keys, join order, estimated rows, filtering estimates, temporary work, sorting, and warnings supported by the engine.
6. Compare estimates with captured runtime rows or timings when available. Do not invent actual row counts from estimates.
7. Consider EXPLAIN ANALYZE only under the separate approval and safety conditions in the guardrails. Record that it executes the query and can impose production load.
8. Keep plan evidence tied to the exact environment, schema state, statistics, and bindings observed.

### 7. Form and test explanations

For each suspect, write:

| Evidence | Proposed cause | Competing explanation | Disconfirming check | Confidence |
| --- | --- | --- | --- | --- |

1. Prefer the explanation that accounts for both runtime frequency and cumulative cost.
2. Separate application amplification from database plan quality. Both can coexist, but fixing one does not prove the other irrelevant.
3. Check whether static caches, entity storage caches, render caching, access filtering, or Views/query alters change the apparent call count.
4. Reject explanations contradicted by the trace, schema, or control flow.
5. Stop at unresolved when evidence cannot distinguish causes. Recommend the smallest additional observation, not an unbounded profiling exercise.

### 8. Recommend a verification plan

Do not implement the fix in this skill.

1. Describe the narrow change category and the behavior it must preserve.
2. Define an equivalent before/after workload with the same environment, data scale, user permissions, cache state, and inputs.
3. Require comparison of wall time, database time, query count, suspect fingerprint count, result count, and access behavior.
4. For an index candidate, include expected read benefit, write and storage cost, deployment mechanism, and rollback verification.
5. For batching, preloading, or reuse, include memory bounds, ordering, freshness, and empty-result behavior.
6. Require relevant functional correctness tests in addition to performance measurements.
7. Do not claim success from a faster single run when cache state, data, or workload changed.

## Report

Write a Markdown report to the user-specified path. If no path was supplied, return it in the response and ask before creating a file. Do not modify source, configuration, schema, caches, or data.

Include:

- target, symptom, success metric, environment, and allowed actions
- evidence coverage matrix, observability-source states, artifact provenance, and bootstrap lane status
- redaction policy
- ranked query fingerprints and cumulative cost
- Drupal ownership and call-path mapping
- confirmed failure families and confidence
- schema and query-plan evidence
- rejected and competing explanations
- residual gaps
- recommended fix direction without implementation
- controlled before/after verification plan
- tooling that would improve evidence, clearly marked as not installed or not enabled

Never present an optimizer estimate, static code pattern, or profiler-free guess as measured application performance.

## Structured contract for `dev-validatecode` routing

When invoked as a specialist subagent by `dev-validatecode` (see `New-MCP-Servers.md` §4
step 9), this skill runs under a structured contract *in addition to* the report above. The
guardrails and workflow prose above remain the source of truth for *how* the analysis is
performed; this section only defines the calling contract.

### Accepted Input

- `validation_run_id` — the orchestration run this call belongs to (scopes `qa/runs/<validation-run-id>/`).
- `requirement_ids[]` — requirement IDs (at their current revision) this call must evaluate.
- `changeset_slice` — only the changed paths/surfaces routed to this specialist, never the whole changeset.

Evaluate only the provided slice and requirements. Missing upstream evidence is a coverage
limitation, never silently reconstructed.

### Structured Output

Return the normal Markdown report AND a compact structured result:

- `specialist_id`: `query-performance-investigator`
- `verdict`: `PASS` | `FAIL` | `BLOCKED` | `DEGRADED` | `NOT_RUN` (aggregate precedence `FAIL` > `BLOCKED` > `PASS`; a degraded or non-executable check is never promoted to `PASS`). Absent measured runtime evidence, the verdict is `BLOCKED` or `NOT_RUN`, never a `PASS` from static/optimizer estimates.
- `findings[]` — each with location, evidence, severity, and the `requirement_id` it bears on.
- `coverage_notes` — surfaces/requirements not fully evaluated and why (e.g. no profiler/query log available).
- `artifact_path` — path under `qa/runs/<validation-run-id>/` where this specialist's detailed artifact was written.

Persist the artifact; do not collapse degraded coverage into success.
