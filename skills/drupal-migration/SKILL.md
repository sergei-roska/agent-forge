---
name: drupal-migration
description: >-
  Активируется при: Migrate API, migrate_drupal, D7→D10/D11 import, source/process/
  destination plugins, migration YAML, migrate debug. Предназначен для build/manage/
  debug content migrations. НЕ активировать для: Composer core upgrades / updb alone
  (→ update-hook-safety / debug_update_state), config cim/cex (→ config-deploy-gate),
  or one-off Batch API imports unrelated to Migrate.
---

# Drupal Migration

## Overview

Import, transform, and load data into Drupal using the Migrate API - verified against this
project's actual source and target structure via MCP, not assumed from memory or a sample
file.

## Scope and Status

- Scope: Drupal 10/11 Migrate API work - YAML migrations, custom source/process/destination
  plugins, drush execution and verification. Includes Drupal 7 content import via
  `migrate_drupal` in principle, but the mechanism-specific details (derived migrations,
  source-DB configuration) are deferred to the spec track below rather than documented here,
  since this project has not yet needed one and the details are version-sensitive.
- Status: active
- **Not in scope, do not conflate with this skill**: composer-driven core version upgrades
  (bumping `drupal/core` constraints, PHP version, `drush updatedb`, config re-export). That
  is a different activity with different tooling (`drupal-config-intelligence` for drift, `composer`,
  `debug_update_state`) and does not go through the Migrate API at all. If that workflow gets
  written up as a skill, it needs its own file - don't extend this one to cover it.
- Excluded: one-off Batch API imports with no Migrate API involvement. Migrations of data
  that lives outside this project's own Lando database stay a Bash/CLI concern (see
  Retrieval Model).

## Retrieval Model

Two tracks, same split used elsewhere in this project's skills. Neither replaces knowing the
Migrate API basics (source/process/destination, YAML shape) - assume that part is known; see
`references/dry-run.md` for a worked pipeline shape instead of a generic template here.

**Before either track: confirm the module stack and migration registration.** Check via
`drupal-codebase-introspect` `list_custom_modules` or `drupal-runtime-inspect` `inspect_modules`
before assuming a source or process plugin is available. Confirm that the migration definition has
completed the project's config lifecycle and appears in `migrate:status`; the presence of YAML on disk
alone does not prove it is registered. If a required module is absent, adding it is an
explicit first step, not an implicit prerequisite.

**Spec track - Context7 (`/drupal/drupal`) or Drupal.org Migrate API docs.**
Ask before trusting memory on: current source/process/destination-plugin discovery syntax -
annotation (`@MigrateSource`) vs PHP attribute (`#[MigrateSource(...)]`) support differs
across Drupal 10 minors, don't assume which one this project's actual core version expects;
the exact process-plugin base-class API; whether `migrate_plus` is needed for a given source
type or core alone covers it; `migrate_drupal`/derived-migration mechanics for a Drupal 7
source, if that's ever the task.

**Local-state track - this project's actual data and structure, not documented anywhere.**
If a server below isn't connected, fall back to a Bash/CLI equivalent and say so in the
output rather than skipping the check.

- **`mysql`** MCP - `mysql_query`: `DESCRIBE <table>`, `SHOW INDEX FROM <table>`,
  `SELECT DISTINCT <col>, COUNT(*) ... GROUP BY <col>` for value-distribution checks on the
  actual source table, before writing a single process plugin. Bare-array success,
  plain-string error, no shared envelope - read results directly. If the source data lives
  in an external dump outside this project's own Lando database, this tool doesn't reach it;
  that connection stays a Bash step.
- **`drupal-runtime-inspect`** MCP — `inspect_entity_types`, `inspect_bundles`, `inspect_fields`
  for target entity structure.
- **`drupal-content-model`** MCP — `inspect_field_usage`, `inspect_reference_graph` for reference
  targets (returns `target_type` plus an explicit `target_bundles` list);
  `inspect_translation` / `inspect_revisioning` when either must be preserved. **If the
  current field response does not include cardinality**, read it from field-storage config via
  `drupal-config-intelligence` `inspect_config_object` with `source: sync` or `both`, or from
  `mysql` by `DESCRIBE`-ing the field's SQL table (a multi-value field has a `delta` column).
- **`local-memory-search`** MCP — call `index_status` first, then `search_hybrid` for existing
  migrations in this codebase, then `search_similar` on the closest one (requires a seed
  `file_path` with a stored vector) to reuse its process pipeline instead of inventing a new one.
- **`drupal-codebase-introspect`** MCP — `find_plugin_classes` to check whether a process plugin that
  already does what you need exists before writing a new one.

## Legacy-Pattern Traps

Where the Migrate API deliberately diverges from a heavily-documented older pattern - worth
stating explicitly because the old pattern's volume in tutorials and prior art pulls toward
it out of habit, even when the newer rule is known.

- **Reaching for a migrate hook (`hook_migrate_prepare_row` and similar) to transform field
  values** is the classic D7-to-D8 migration reflex, and it's what most older tutorials show.
  Prefer a process plugin for value transformation - it's testable in isolation and composes
  with `sub_process` / `migration_lookup`, a hook implementation doesn't. This is not a
  blanket ban on the hook: row-level filtering/skipping logic that's awkward to express as a
  process pipeline is a legitimate use of `hook_migrate_prepare_row` - the trap is using it
  for per-field transformation that a process plugin would do more transparently.
- **Annotation-style plugin discovery (`@MigrateSource`, `@MigrateProcessPlugin`,
  `@MigrateDestination`)** is what most existing examples online still use. Confirm via the
  spec track which discovery mechanism this project's actual core version expects before
  copying a plugin skeleton from a blog post or an older module.

## Workflow

1. **Confirm the module stack.** See Retrieval Model above - don't assume `migrate_plus` or
   a given source plugin's provider is already enabled.
2. **Source facts, live.** For SQL sources, use `mysql` `DESCRIBE` / `SHOW INDEX` /
   distribution queries on the actual source table. For every source type, establish stable,
   unique source IDs and actual field values - don't assume them from a sample export or a
   client's spec document.
3. **Target facts, live.** `drupal-runtime-inspect` for entity/bundle/field structure;
   `drupal-content-model` for field usage, references, translation, and revisioning;
   cardinality via the workaround above when the field response does not provide it.
4. **Reuse before writing.** `local-memory-search` (`index_status` first) for an existing migration to extend or
   copy; `drupal-codebase-introspect` `find_plugin_classes` for an existing process plugin before
   authoring a new one.
5. **Write migration YAML.** `source` / `process` / `destination`, cross-referenced against
   steps 2-3, not against assumption. `sub_process` expects an array of associative arrays;
   an `explode` result is an array of scalar strings and needs a different pipeline or an
   explicit transformation into child arrays before `sub_process`.
6. **Implement a custom plugin only if step 4 found nothing reusable.**
7. **Verify.** Run the checklist below before considering the migration done.

## Validation Checklist

1. Migration YAML has a unique `id`; every plugin in `source`/`process`/`destination`
   resolves to something real, confirmed in step 4, not assumed.
2. The migration is visible in `migrate:status` after its intended config lifecycle has run.
3. Source IDs are stable and unique. For SQL sources, they match a primary or unique key
   confirmed via `mysql` `DESCRIBE` / `SHOW INDEX`; for other source types, verify them from
   the source's actual structure.
4. Process pipeline handles every source column verified nullable in step 2
   (`skip_on_empty` or equivalent) - not just the ones that happened to be non-null in a
   sample.
5. Every migration named in `migration_dependencies` is real and has a documented reason:
   a process reference or a required execution order. A dependency that has neither is a sign
   the plan and YAML have drifted apart.
6. A limited test import with `--limit` completed before a full run. It is a real write, so
   use an isolated target or roll it back before the full run. Review the result via
   `drupal-operations-debug` `debug_watchdog` (`type: migrate`) — severity is exact equality,
   not a range; loop `0`–`3` for emergency-through-error coverage. If bootstrap fails after the
   import, fall back to Bash/CLI log reads and say so.
7. Rollback tested in reverse dependency order and confirmed to leave no orphaned entities or
   data on any migration in the chain, not just the last one - a reported success does not
   confirm this.
8. Re-run with `--update` verified to produce the same result, not duplicates - one
   successful run does not confirm idempotency.
9. Every drush command actually run with the project's `lando` prefix
   (`lando drush migrate:...`) - host-side execution silently misbehaves.

## References

- `references/dry-run.md` - a worked limited-test-import pipeline illustrating the steps
  above, not a historical migration from this project - none exists yet. Verify every
  plugin/module choice in it against this project's actual state before reusing it.
- Spec track (Context7 `/drupal/drupal`, Drupal.org Migrate API docs) for current YAML/plugin
  syntax - don't hold a second copy of it here, it drifts.
