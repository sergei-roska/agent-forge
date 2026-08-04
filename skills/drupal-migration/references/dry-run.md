# Limited Test Import: Drupal Migration

## Status

Illustrative pipeline shape, not a historical migration from this project. Verify every
plugin and module choice, and confirm that the migration is registered, against this
project's actual state via the Retrieval Model in `SKILL.md` before reusing it.

## Example Task

Import doctor profiles from a CSV file into Drupal nodes with taxonomy term references for
specialties.

## Applied Workflow

1. Source: CSV with columns `id`, `name`, `title`, `bio`, `specialties` (pipe-separated),
   `location_name`.

2. Migration plan (2 migrations in dependency order):
   - `doctor_terms` - import specialties as taxonomy terms.
   - `doctor_nodes` - import doctor nodes referencing those terms.

3. YAML for `doctor_nodes`:
   ```yaml
   id: doctor_nodes
   label: 'Import doctor profiles'
   migration_group: doctors
   source:
     plugin: csv
     path: private://imports/doctors.csv
     ids: [id]
   process:
     title: name
     field_title: title
     body/value: bio
     body/format:
       plugin: default_value
       default_value: full_html
     field_specialties:
       - plugin: explode
         delimiter: '|'
         source: specialties
       - plugin: migration_lookup
         migration: doctor_terms
     field_location:
       plugin: entity_lookup
       entity_type: taxonomy_term
       bundle: locations
       value_key: name
       source: location_name
   destination:
     plugin: 'entity:node'
     default_bundle: doctor
   migration_dependencies:
     required:
       - doctor_terms
   ```

   `explode` returns multiple scalar values, and the following `migration_lookup` runs for
   each value. Do not use `sub_process` here: it expects an array of associative arrays, not
   an array of specialty-name strings.

4. Run:
   ```bash
   # Limited test import: these commands write destination data.
   lando drush migrate:import doctor_terms --limit=5
   lando drush migrate:import doctor_nodes --limit=5
   lando drush migrate:rollback doctor_nodes
   lando drush migrate:rollback doctor_terms

   # Full run after the limited test import and rollback pass.
   lando drush migrate:import doctor_terms
   lando drush migrate:import doctor_nodes
   lando drush migrate:status --group=doctors --fields=id,status,total,imported,unprocessed
   ```

## What "done" looks like

- Both migrations are registered and show `Idle`, `Imported = Total`, and `Unprocessed = 0`
  via `lando drush migrate:status --group=doctors`.
- Imported node count matches source row count - confirmed by comparing `mysql`
  `SELECT COUNT(*) FROM <source_table>` against the actual node count, not by the drush
  command's exit code alone.
- The limited test import was rolled back before the full run, unless it used an isolated
  destination.
- Rollback in reverse dependency order (`doctor_nodes` before `doctor_terms`) leaves no
  orphaned terms or nodes - confirmed by re-checking counts after rollback, not by the
  rollback command reporting success.
- Re-import with `--update` reproduces the same node count and field values rather than
  creating duplicates - this is what actually demonstrates idempotency; a single successful
  first run does not.

This describes the expected shape of a correct run, not a report of one that has already
happened - there is no existing migration in this codebase to cite instead.
