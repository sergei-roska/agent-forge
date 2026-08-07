---
name: update-hook-safety
description: >-
  Активируется при: hook_update_N, hook_post_update_*, updb, pending updates, schema
  change, field type change via update, post_update, update hook review/author/execute,
  "safe update", diagnosable updates when bootstrap may die. Предназначен для safe
  authoring/review/verification of updates. Preconditions: bootstrap for live update
  position when mutating. НЕ активировать для: config cim/cex gate (→ config-deploy-gate),
  pre-delete blast radius only (→ reference-blast-radius), Migrate API imports
  (→ drupal-migration), Composer core upgrades alone.
---

# Drupal Update Hook Safety

Author updates that remain diagnosable when Drupal no longer bootstraps and that do not hide partial schema or data changes.

Load [`../_shared/mcp-lane-preflight.md`](../_shared/mcp-lane-preflight.md) when using MCP
ops/config/content tools. There is no `drupal-db-ops` server — live update state comes
from `drupal-operations-debug` (Drush bootstrap) or from filesystem + read-only `mysql`.

## Guardrails

- Treat successful bootstrap (`drupal-operations-debug` `debug_environment_summary`) as
  the minimum for authoring or executing an update with live schema/update-position
  evidence. Without it, filesystem review is possible, but live schema, installed update
  position, and data preconditions are unknown. Stop before editing and report the
  infrastructure requirement unless the user explicitly authorizes filesystem-only review.
- Separate read-only investigation from mutation. Do not run an update, change an installed
  schema version, repair data, or alter a database without explicit user approval for that
  environment.
- Never renumber, reuse, or edit the behavior of an update that may already have run on any
  environment. Add a new update instead. If execution history is uncertain, stop and ask.
- Do not assume a hook is transactional. DDL and bulk work can leave a partial state. Define
  detectable preconditions, completion state, and recovery behavior before implementation.
- Make reruns safe, but do not turn contradictory state into a silent no-op. Return early
  only when the complete intended postcondition is already true; fail loudly on partial or
  incompatible state.
- Keep update code self-contained against the historical state it migrates. Do not derive an
  old schema definition from the module's current hook_schema(), current entity definitions,
  or mutable configuration.
- Verify version-sensitive Update API rules against current official Drupal API documentation
  and the project's installed and target Drupal versions before selecting APIs, signatures,
  numbering conventions, or execution order.
- Do not use normal entity CRUD inside hook_update_N unless current official documentation
  explicitly establishes it as safe for the exact operation. Prefer the Schema/Database APIs
  for owned tables and the narrowly applicable EntityDefinitionUpdateManager methods for
  entity definitions. Use hook_post_update_NAME for fully bootstrapped entity-data work when
  its ordering is appropriate.
- Never use raw SQL to mutate Drupal-managed entity or field storage. The mysql MCP surface
  is read-only evidence, not an implementation path.
- Do not start or rebuild the local-memory index without explicit user approval
  (`local-memory-indexer`).
- Run project commands through Lando. Use MCP tools before shell commands when they answer
  the same question.
- If a field storage type changes, read the project procedure at
  `.claude/agents/drupal-builder/rules/drupal-field-type-change.md` before planning. Reconcile
  that procedure with current Drupal documentation and the actual deployment order; do not
  copy its example blindly.
- Keep each update behavior-preserving and reviewable. Do not combine a schema or
  data-migration fix with unrelated modernization or style cleanup.

## Workflow

### 1. Fix the update contract

1. Identify the owning custom module, the old state, the intended postcondition, affected
   environments, and whether the task is review-only, authoring, execution, recovery, or
   verification.
2. Classify each operation:
   - owned-table schema change
   - entity or field definition change
   - configuration data-model change
   - bulk data change
3. Choose hook_update_N for operations that must run in the numeric update phase with its
   restricted API assumptions. Choose hook_post_update_NAME only when the work requires the
   fully bootstrapped post-update phase and running after all numeric updates is correct.
4. For a mixed change, define explicit phase boundaries. Do not let a post-update assume
   configuration import or another deployment step has already happened unless the verified
   project pipeline guarantees that order.
5. Record invariants before writing code: source-state predicate, target-state predicate,
   acceptable empty state, data-loss policy, batch cursor, failure behavior, and recovery
   path.

### 2. Resolve the lane once

1. Call `drupal-operations-debug` `debug_environment_summary`.
   - On success, record bootstrap available and continue with live tools.
   - On failure, preserve the raw error text. Continue only with the read-only filesystem
     numbering review in section 3 and custom-code impact mapping in section 4, plus
     optional read-only `mysql` if the user confirms DB reachability another way. Do not
     finalize an identifier or edit without explicit approval of that limited lane.
2. Reuse that lane decision for the whole run. This skill does not need an HTTP-serving
   probe.

A half-applied update that prevents bootstrap is a normal degraded case, not permission to
skip inspection — use filesystem + mysql evidence and say live MCP update-state is
unavailable.

### 3. Establish update position and numbering

1. Resolve update-state evidence:
   - when bootstrap works, call `drupal-operations-debug` `debug_update_state` with
     `include_pending: true` (adds the pending-hook details map). `include_failed` is
     currently a no-op reserved parameter — do not claim failed-update details from it.
   - without bootstrap, skip `debug_update_state` and record installed numeric schema
     version, pending numeric updates, pending post-updates, and failed-update evidence as
     unknown unless read-only `mysql` / key_value inspection is approved and used; continue
     with the filesystem-only steps below
2. When live evidence exists, record the installed numeric schema version, pending numeric
   updates, pending post-updates, and failed-update evidence separately. Do not infer
   post-update completion from the module's numeric schema version.
3. Enumerate the target custom module's actual `<module>.install` and
   `<module>.post_update.php` files recursively from the verified custom-code roots. Read
   function declarations directly. Do not use `drupal-codebase-introspect`
   `find_hook_implementations` for numbered updates.
4. For hook_update_N:
   - collect every numeric implementation from executable declarations, not comments
   - detect duplicate numbers and malformed module prefixes
   - read hook_update_last_removed when present
   - with live state, calculate the lower bound from repository implementations, installed
     schema state, removed-update boundary, branch history, and current official numbering
     guidance
   - without live state, calculate only a provisional repository lower bound; live state
     can invalidate it
   - preserve the established module numbering width and monotonic sequence
5. For hook_post_update_NAME:
   - detect duplicate function names
   - inspect lexical execution order and any removed-post-update declarations
   - choose a descriptive unique name whose ordering is intentional
6. Stop on a collision, divergent branch sequence, installed version ahead of the available
   code, or ambiguous execution history. Do not guess the next identifier. Without live
   state, carry the provisional repository result into section 4, then stop before live
   preconditions or editing.

### 4. Map custom-code impact

This section is filesystem-only and remains available without bootstrap.

1. Call `local-memory-search` `index_status`. Record index freshness and whether semantic
   embeddings are complete.
2. Use `search_keyword` for exact old and new table names, column names, field machine
   names, configuration keys, and update helper names. Restrict conclusions to verified
   custom-code paths and classify executable dependencies separately from comments,
   documentation, fixtures, and update code.
3. Use `find_callers` only for actual PHP symbols involved in the transition. Do not treat
   a table, column, field, or configuration key as a callable symbol.
4. Read each relevant match and identify queries, entity queries, Views/config declarations,
   service code, tests, exports, and integrations that depend on the old shape.
5. If the index is stale or incomplete, label the coverage limitation and supplement it with
   exact filesystem search over the custom-code roots. Do not report absence from an
   incomplete index as no usage.
6. Record the file-level blast radius and required compatibility window. Stop if a consumer
   cannot move atomically with the update.

### 5. Capture live preconditions

When the database is reachable (bootstrap and/or approved mysql):

1. Use `mysql` `mysql_query` for read-only raw schema facts:
   - `DESCRIBE <table>`
   - `SHOW INDEX FROM <table>`
   - `SHOW CREATE TABLE <table>`
2. Resolve table and column identifiers from verified code and live results. Never
   interpolate an unverified user string into a query.
3. Capture only the data facts needed to prove safety: affected-row counts, null/duplicate
   distributions, key ranges, and orphan checks. Avoid reading or reporting sensitive row
   values.
4. When bootstrap works, use `drupal-runtime-inspect` `inspect_fields` and
   `drupal-content-model` `inspect_field_usage` for affected entity fields.
5. Without bootstrap, mark runtime field metadata unavailable. Do not replace it with
   assumptions from YAML or raw tables alone.
6. Check relevant configuration drift before the update when bootstrap works:
   - `drupal-config-intelligence` `detect_config_drift` and `diff_active_vs_sync`
   - if responses show warnings, `drift_count: null`, or sync-only evidence, report it as
     partial — never as a clean active-state comparison
7. Separate pre-existing drift from changes caused by the update. Stop if relevant drift
   makes the source state ambiguous.

### 6. Design the failure and rerun model

Before editing, write a compact state table:

| Observed state | Meaning | Action |
| --- | --- | --- |
| complete old state | safe first run | apply |
| complete target state | already complete | no-op with explicit result |
| recognized partial state | interrupted prior run | resume or repair by a defined branch |
| contradictory state | unsafe or unknown | throw with actionable context |

Then define:

1. Which operation can commit before the next one begins.
2. How a rerun detects already-created tables, columns, keys, or migrated rows.
3. How a partial batch resumes without repeating completed records.
4. Which counts or checksums prove no records were skipped or duplicated.
5. What an operator must restore or repair if the update cannot continue.

Never implement a catch-all "if it exists, return" guard when multiple postconditions must
agree.

### 7. Author the update

1. Keep each hook focused on one coherent historical transition.
2. Embed the exact historical schema specification needed by that transition.
3. For owned-table schema changes, use Drupal's current Schema and Database APIs with
   explicit existence and compatibility checks.
4. For entity or field definitions, retrieve the last-installed definition and use only the
   specific EntityDefinitionUpdateManager operation verified for the target range. Never
   call a broad apply-all operation.
5. For configuration migrations, update active configuration according to the schema that
   existed for that transition and follow current official trusted-data guidance.
6. For bulk work:
   - use `$sandbox` when one pass can exceed request or memory limits
   - advance by a stable immutable key, not offset pagination over rows being changed
   - persist the cursor, processed count, failure context, and `#finished`
   - handle zero rows and deleted/concurrently changed rows explicitly
   - make each item safe to encounter again
7. Throw a meaningful update exception on an unsafe state. Return a concise operator-visible
   summary with affected, skipped, and unresolved counts.
8. Re-read the complete artifact and inspect the diff. Confirm no existing update was
   renumbered or behaviorally rewritten.

### 8. Verify before execution

1. Run PHP syntax and the project's configured static-analysis and coding-standard gates
   through Lando.
2. Add or update an automated update-path test when the project has an established test
   pattern or the migration risks data loss. Build the fixture from the real old state and
   assert exact schema, data, config, and pending-update outcomes.
3. Test these cases in an isolated disposable database or restorable snapshot:
   - complete old state
   - empty data set
   - partial batch resume
   - complete target state rerun
   - contradictory state failure
4. Do not test reruns on a shared environment by manually lowering system.schema or invoking
   a hook directly. Obtain explicit approval before any such state mutation, even in a local
   environment.
5. Present the planned update command, environment, backup or restore point, expected row
   counts, and recovery path. Execute only after approval.

### 9. Execute and verify live state

1. Record the start time and baseline `debug_update_state` result (when bootstrap works).
2. Run the project's supported update command through Lando.
3. If Drupal stops bootstrapping:
   - re-check `debug_environment_summary`; if it fails, use read-only mysql checks to
     identify the exact schema state
   - do not reset the schema version or perform repair mutations without a new explicit
     approval
4. After completion, verify:
   - `debug_update_state` shows the numeric version advanced and the numeric hook is no
     longer pending, or shows the named post-update is no longer pending (when bootstrap
     works)
   - mysql schema facts match the exact target shape
   - affected, skipped, and unresolved counts match the preflight model
   - relevant config drift did not worsen
   - field metadata and usage still resolve when bootstrap works
5. Query `debug_watchdog` and `debug_failed_operations` when bootstrap works, bounded from
   the recorded start time. Because both severity filters are exact equality, query
   severities 0, 1, 2, and 3 separately.
6. If watchdog returns an item-level `error` (dblog/table unavailable), report the logging
   gap and inspect the project's configured log destination. Do not report "no failures".
7. Remember that a bootstrap fatal may never reach watchdog. When the site becomes
   unbootable, include the relevant PHP/runtime log in the recovery evidence using the
   project's approved access path.
8. Re-run the disposable-state idempotency and partial-resume tests after the final code
   change. A normal second update command that skips an already-recorded hook is not proof
   that the hook body itself is rerunnable.

## Output

Report:

- task mode, target module, artifacts, and environment
- bootstrap status and any degraded or unavailable surfaces
- installed schema position, pending/failed updates, and chosen identifier rationale
- old-state facts, intended postconditions, affected-row estimates, and sensitive-data
  handling
- local-memory index mode, custom-code blast radius, and any search coverage limitation
- config drift baseline
- state table, batch cursor, idempotency proof, and recovery plan
- changed files and diff summary
- validation and update-path test results
- execution approval and exact command, when execution was requested
- post-run schema, update-state, watchdog, and failed-operation evidence
- residual uncertainty and manual decisions

Never describe an update as safe merely because it ran once or disappeared from the pending
list.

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

- `specialist_id`: `update-hook-safety`
- `verdict`: `PASS` | `FAIL` | `BLOCKED` | `DEGRADED` | `NOT_RUN` (aggregate precedence `FAIL` > `BLOCKED` > `PASS`; a degraded or non-executable check is never promoted to `PASS`). An update that could only be validated against a non-disposable target is `BLOCKED`.
- `findings[]` — each with location, evidence, severity, and the `requirement_id` it bears on.
- `coverage_notes` — surfaces/requirements not fully evaluated and why (e.g. no disposable clone available, post-run evidence unread).
- `artifact_path` — path under `qa/runs/<validation-run-id>/` where this specialist's detailed artifact was written.

Persist the artifact; do not collapse degraded coverage into success.
