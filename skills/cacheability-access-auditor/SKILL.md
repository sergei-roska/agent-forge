---
name: cacheability-access-auditor
description: >-
  Активируется при: cache contexts/tags/max-age mismatch, stale permission content,
  access decision vs cache metadata, max-age 0 abuse, cacheability security review,
  pre-release cache correctness audit. Предназначен для access+cacheability defect
  audit on custom code (report-only). НЕ активировать для: wrong template/markup
  diagnosis (→ render-path-debugger), cache bin bloat ops (→ debug_cache_state /
  incident-triage), or EntityQuery pattern scans (→ entity-query-analyzer).
---

# Drupal Cacheability and Access Auditor

Find cacheability defects without changing source, configuration, caches, or runtime state.

Load [`../_shared/mcp-lane-preflight.md`](../_shared/mcp-lane-preflight.md) before section 4
when runtime verification is required.

## Guardrails

- Remain report-only. Do not edit source or configuration, clear or warm caches, enable debug settings, or install tooling.
- Default scope to custom modules, custom themes, and custom profiles. Include core or contributed extensions only when the user explicitly requests them.
- Establish installed and target Drupal versions, custom-code roots, configured analyzers, and real project commands before classifying findings.
- Treat access correctness and cacheability correctness as separate questions. A correct allow or deny result can still carry incorrect cacheability metadata.
- Infer required metadata from actual dependencies, not from method names or a fixed checklist. Request-context dependencies need appropriate cache contexts, Drupal-managed data dependencies need cache tags or cacheable dependencies, and time-sensitive results need a justified max-age.
- Do not assume that every AccessResult or render array needs additional metadata. Constant results and already-propagated cacheable dependencies can be correct.
- Verify version-sensitive APIs and available cache contexts against current official documentation and the project's target range. Do not hardcode a context merely because it is common.
- Discover installed static analyzers and their configured rules. Treat them as evidence sources, not mandatory dependencies or complete coverage. Never collapse absence, missing configuration, excluded scope, execution failure, baseline suppression, findings, and a completed clean run into one status.
- Use local-memory-search only when it is available and an index already exists. Do not start or rebuild an index. An absent, stale, or partial index requires exact filesystem search and a reported coverage limitation.
- Do not claim runtime bubbling from `drupal-render-theming` `inspect_render_array` or `summarize_render_path`. The former strips `#cache` and `#attached`; the latter reports the render path, not cacheability metadata.
- Treat `drupal-operations-debug` `debug_cache_state` as cache-bin health evidence only. It does not connect a cache entry to a route or prove that a response varies or invalidates correctly.
- There is no `drupal-db-ops` or `drupal-ops` server. Bootstrapped registry tools live on `drupal-runtime-inspect`; render-path tools on `drupal-render-theming`; ops tools on `drupal-operations-debug`.
- Do not send authenticated requests, exercise state-changing routes, or perform variation tests against a shared environment without explicit approval.

## Workflow

### 1. Fix scope and coverage

1. Record the audit scope, installed and target Drupal versions, environment, and requested report path.
2. Identify configured commands for PHP static analysis, coding standards, functional tests, and cacheability-specific checks. Run project commands through the project's established environment wrapper.
3. Build a coverage matrix before scanning:

| Surface | Evidence source | Available | Effective coverage | Limitation |
| --- | --- | --- | --- | --- |
| AccessResult construction and combination | analyzer plus source review | yes/no | verified scope | gap |
| Route and entity access callbacks | registry plus source review | yes/no | verified scope | gap |
| Render arrays and lazy builders | analyzer plus source review | yes/no | verified scope | gap |
| Cacheable responses | analyzer plus source review | yes/no | verified scope | gap |
| Runtime response metadata and variation | configured test/debug source | yes/no | verified scope | gap |

A clean result on one row never closes another row.

4. Record each analyzer in exactly one execution state:
   - not installed
   - installed but no relevant rule configuration found
   - configured but the requested custom-code scope is excluded or unverified
   - attempted but failed to execute or parse
   - completed with findings
   - completed without reported findings
5. Record baseline state separately: no baseline, baseline irrelevant to this surface, relevant suppressions present, or baseline effect unresolved.
6. Treat only completed states as executed coverage. Call a result clean only when the command, rules, files, and baseline effect are all verified.

### 2. Enumerate candidate code

1. Run every installed filesystem-capable analyzer that has a verified relevant rule set. Preserve the command, scope, exit state, rule identifier, file, line, raw message, and relevant baseline suppressions.
2. Use `drupal-codebase-introspect` inventory and registry finders where available to locate custom controllers, plugins, services, hooks, preprocess functions, and route handlers. Treat finder output as recall and verify every path in source.
3. Discover access-result factories and combinations, access callbacks, entity access handlers, render arrays, lazy builders, cacheable responses, CacheableMetadata operations, addCacheableDependency calls, and explicit #cache declarations.
4. If local-memory-search is usable, inspect index_status first. Use exact keyword search for identifiers and find_callers only for real PHP symbols. If it is unavailable or incomplete, use exact filesystem search over every verified custom-code root.
5. Read each candidate in context. Separate executable code from comments, examples, fixtures, patches, and tests.

Do not use absence from an analyzer, registry finder, or partial index as proof that the surface is clean.

### 3. Build a dependency ledger

For each candidate, record:

| Output or decision | Branch or return path | Request-state inputs | Drupal data inputs | Time or external inputs | Metadata attached here | Metadata propagated later |
| --- | --- | --- | --- | --- | --- | --- |

1. Trace every value that can change the access result or rendered output, including current account state, permissions, roles, route parameters, query arguments, language, theme, configuration, entities, lists, and time-sensitive or external state.
2. Determine whether the dependency is already represented by a cacheable object or metadata added later in the same response path.
3. Follow all return branches. Do not validate only the allowed branch or only the main render array.
4. For combined access results, inspect how metadata from every operand reaches the final result. Do not infer combination behavior from boolean logic alone.
5. For rendered entities or configuration-derived output, verify propagation through cacheable dependencies instead of accepting manually guessed tags without evidence.
6. Distinguish deliberate uncacheability from a workaround. max-age zero can prevent a leak while hiding a performance defect; classify both effects separately.

### 4. Verify runtime evidence when available

Run this section only when a configured, authorized source can expose response cacheability or variation behavior.

1. Resolve only the lanes required by the available runtime evidence:
   - If runtime verification is not required or no authorized source exists, do not run preflight. Retain the static findings and mark runtime propagation unverified.
   - When bootstrapped registry or render evidence is required, run preflight probe 1: `drupal-operations-debug` `debug_environment_summary`. On failure, record the error text; retain the static audit; mark route, plugin, render, and response propagation unverified. Read `summary`, `warnings[]`, and item-level fields — do not branch on invented error-code constants.
   - Establish HTTP serving separately only when an authorized response or variation check requires a serving site. Run preflight probe 2 (Bash `curl`) per the shared reference. A successful Drush call is not an HTTP-serving check.
2. When bootstrap is available, use `drupal-runtime-inspect` for routes, services, and plugins; `drupal-render-theming` for render-path and theme state (`inspect_theme_state`, not `inspect_themes`); and `drupal-operations-debug` `debug_cache_state` only for bin health.
3. Use configured functional tests, response metadata headers, profiler output, or another verified source that actually exposes contexts, tags, and max-age.
4. When authorized to compare requests, vary one dependency at a time and hold route, content, language, and other inputs constant. Record principals and inputs without exposing credentials or personal data.
5. Do not treat cache-bin entry counts, a successful page load, or different HTML alone as proof that cache keys and invalidation are correct.

If no valid runtime source exists, report the gap rather than manufacturing a verification method.

### 5. Classify findings

Use these confidence classes:

- Confirmed: a changing dependency is proven and required metadata is absent from the complete return or response path.
- Likely: source evidence is strong, but later propagation or runtime response metadata cannot be observed.
- Tool finding: an analyzer reported a rule violation that still requires source classification.
- False positive: metadata is constant, already propagated, or the candidate is non-executable.
- Unresolved: dynamic code, missing tooling, or unavailable runtime prevents classification.

Assign impact separately:

- cross-user or cross-permission result reuse
- stale access after permission or configuration change
- stale rendered data after entity or list change
- excessive invalidation or cache fragmentation
- deliberate uncacheability with performance cost

Do not downgrade a potential data disclosure merely because ordinary functional tests pass.

## Report

Write a Markdown report to the user-specified path. If no path was supplied, return the report in the response and ask before creating a file. Do not modify audited source or configuration.

Include:

- scope, versions, environment, and exclusions
- coverage matrix and unavailable evidence sources
- local-memory mode or filesystem-search fallback
- dependency ledger for confirmed and likely findings
- findings grouped by confidence and impact
- file and line evidence
- bootstrap and HTTP lane status, when used
- analyzer commands, execution states, scopes, baselines, and results
- false positives and their rationale
- residual coverage gaps and recommended tooling not currently installed

Never describe the codebase as cache-safe when a promised surface or runtime propagation remained unverified.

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

- `specialist_id`: `cacheability-access-auditor`
- `verdict`: `PASS` | `FAIL` | `BLOCKED` | `DEGRADED` | `NOT_RUN` (aggregate precedence `FAIL` > `BLOCKED` > `PASS`; a degraded or non-executable check is never promoted to `PASS`). Unverified runtime propagation of cache metadata is `DEGRADED` or `BLOCKED`, never `PASS`.
- `findings[]` — each with location, evidence, severity, and the `requirement_id` it bears on.
- `coverage_notes` — surfaces/requirements not fully evaluated and why.
- `artifact_path` — path under `qa/runs/<validation-run-id>/` where this specialist's detailed artifact was written.

Persist the artifact; do not collapse degraded coverage into success.
