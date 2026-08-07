---
name: reference-blast-radius
description: >-
  Активируется при: before delete/rename/remove field, bundle, vocabulary, content type,
  media type; "что сломается", impact analysis, dependency check, unused field?, safe to
  delete?, type change blast radius. Предназначен для evidenced impact + coverage gaps
  (report-only). НЕ активировать для: writing/running hook_update_N (→ update-hook-safety),
  config object delete deps only (→ trace_config_dependencies / config-deploy-gate),
  code-only deprecation scans (→ deprecation-assistant).
---

# Drupal Reference Blast Radius

Before deleting or changing a field, bundle, vocabulary, or content type, enumerate the
evidenced impact and state every coverage gap. Report only; do not perform the change.

Load [`../_shared/mcp-lane-preflight.md`](../_shared/mcp-lane-preflight.md). This skill
needs a successful `drupal-operations-debug` bootstrap probe for content-model and config
graphs. The HTTP probe is not required unless the user also asks about a live page.

## Guardrails

- Remain report-only. Do not delete fields, change field types, uninstall modules, run
  updates, or edit config.
- Never report "nothing depends on this" when any required step was truncated, degraded,
  failed, or when code search used an incomplete index without a filesystem fallback.
- Know which of this skill's tools actually paginate:
  - `drupal-content-model` `inspect_field_usage` applies `limit` / `offset` and returns
    `total` — page until complete when `total` exceeds the page.
  - `drupal-runtime-inspect` `inspect_fields` does **not** apply `offset` (SharedArgs may
    appear in the schema; the handler returns the full field list). Do not invent paging.
  - Both may still bound large text via `max_chars` — treat that as bounded coverage, not
    something `offset` fixes.
  - `inspect_reference_graph`, `inspect_display_modes`, `inspect_translation`,
    `inspect_revisioning`, and `drupal-config-intelligence` graph tools (`trace_config_dependencies`,
    `analyze_config_impact`) have no effective list paging — completeness comes from
    enumerating every source entity type and bundle / every config name yourself.
- Call `local-memory-search` `index_status` before search. Prefer `search_keyword` on the
  exact machine name; fall back to exact filesystem search over PHP, Twig, and YAML when
  the index is unusable.
- Cardinality and raw storage schema are not in `inspect_fields` output. When data-volume
  or storage shape matters, read field storage via `drupal-config-intelligence`
  `inspect_config_object` with `config_name` like `field.storage.<entity_type>.<field>` and
  `source: sync` (or `both` when bootstrap works), or approved read-only SQL via `mysql`
  after confirming the DB is reachable — do not invent cardinality. There is no
  `read_sync_config` tool.
- Verify version-sensitive field/storage APIs against current docs and the project's
  target Drupal 10/11 range before recommending a change procedure. This skill answers
  "what is affected?", not "how to migrate".
- When a schema or bulk-data update is required, hand off to `update-hook-safety`. Do not
  author update hooks here.

## Workflow

### 1. Fix the target

1. Record the exact target: field machine name, entity type + bundle, vocabulary, or
   content type, and the intended operation (delete, rename, type change, uninstall).
2. Record installed and target Drupal majors for the report label only.
3. Run preflight probe 1 (`drupal-operations-debug` `debug_environment_summary`). If it
   fails, report that content/config graphs are unavailable and stop short of a clean
   "safe to delete" conclusion.

### 2. Content-model surface

Using `drupal-content-model` when bootstrap works:

1. `inspect_field_usage` with `entity_type_id` (optional `bundle`, `query`, `limit`,
   `offset`) for every bundle carrying the field (or equivalent for the target type).
   Page with `offset` when `total` exceeds the page size.
2. `inspect_reference_graph` is source-scoped, not a reverse lookup. Enumerate relevant
   source entity types and bundles, then filter returned edges by the target entity type
   and allowed target bundles. Do not call it only on the target bundle and assume inbound
   references are complete.
3. `inspect_display_modes` for form/view displays that will be orphaned or emptied.
4. When translation or revisions may apply, `inspect_translation` and
   `inspect_revisioning` — those multiply the data-loss surface.

For field definition facts (type, required, provider), use `drupal-runtime-inspect`
`inspect_fields` with `entity_type_id` and optional `bundle`.

### 3. Config dependents

Using `drupal-config-intelligence` on the target's config object name(s):

1. `trace_config_dependencies` (`config_name`, optional `max_depth`, `direction`)
2. `analyze_config_impact` (`config_name`)

Surface views, displays, form modes, and other dependent config. If
`method: filesystem_fallback`, `source_of_truth: config_sync`, or warnings show active
storage was unavailable, mark config blast radius incomplete.

### 4. Code and template references

1. `drupal-codebase-introspect` `trace_runtime_to_code` for runtime objects already
   identified.
2. Exact keyword search for the machine name across PHP, Twig, and YAML (`local-memory-search`
   `search_keyword` after `index_status`, else filesystem). This catches hard-coded usages
   no dependency graph records, such as `$entity->field_foo`, `content.field_foo` in Twig,
   migration process pipelines, and test fixtures.
3. Separate executable references from comments, examples, and historical update
   artifacts when classifying risk.
4. Do not group `drupal-codebase-introspect` finder hits by a derived `module` field;
   filter paths yourself.

### 5. Data volume at risk

1. From usage and storage evidence, estimate whether data exists for the target (bundles
   with values, reference counts, revision/translation multipliers).
2. If counts are unavailable, say so. Do not claim zero rows without a verified source.
3. Flag destructive operations that need a schema update or data migration for handoff
   to `update-hook-safety`.

### 6. Classify impact

Produce a categorized list. Mark each item's evidence source and completeness:

| Category | Examples | Completeness |
| --- | --- | --- |
| Config dependents | views, displays, form modes, other config | full / truncated / degraded |
| Code references | PHP field access, services, plugins | full / partial index / filesystem only |
| Template references | Twig `content.field_*`, preprocess | full / partial |
| Data volume | rows, revisions, translations, references | measured / unknown |
| Handoffs | update-hook-safety, human product decision | required / not required |

## Report

Return Markdown in the response, or write to a user-specified path when asked. Do not
modify the site.

Include:

- target and intended operation
- bootstrap / lane status
- categorized impact tables with evidence sources
- explicit incomplete surfaces (degraded, truncated, index gaps)
- data-loss multipliers (translation, revisioning)
- whether a schema/update-hook handoff is required
- verdict language:
  - **impact enumerated** — required steps complete; list may be non-empty
  - **impact incomplete** — do not proceed; name the gaps
  - never "nothing depends on this" under incomplete coverage

Do not prescribe the field-type-change implementation; point to the project's field-change
procedure or `update-hook-safety` when writing is needed.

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
limitation, never silently reconstructed. `trace_code_references` supplies supported edges;
unsupported dynamic references remain explicit gaps.

### Structured Output

Return the normal Markdown report AND a compact structured result:

- `specialist_id`: `reference-blast-radius`
- `verdict`: `PASS` | `FAIL` | `BLOCKED` | `DEGRADED` | `NOT_RUN` (aggregate precedence `FAIL` > `BLOCKED` > `PASS`; a degraded or non-executable check is never promoted to `PASS`). Incomplete impact coverage is `BLOCKED`, never "nothing depends on this".
- `findings[]` — each with location, evidence, severity, and the `requirement_id` it bears on.
- `coverage_notes` — surfaces/requirements not fully evaluated and why (e.g. unsupported dynamic references).
- `artifact_path` — path under `qa/runs/<validation-run-id>/` where this specialist's detailed artifact was written.

Persist the artifact; do not collapse degraded coverage into success.
