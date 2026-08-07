---
name: drupal-cli-scaffold
description: >-
  Активируется при: create module, scaffold, generate controller/form/service/entity/plugin,
  lando drush generate, hand-writing module skeleton. Предназначен для non-interactive
  `lando drush generate` boilerplate before any hand-written files. НЕ активировать для:
  PHPUnit/JS test scaffolding (→ drupal-testing:scaffold_test_skeleton via dev-testcode),
  SDC component authoring (→ drupal-sdc-workflow), or Migrate plugin generation
  (→ drupal-migration).
---

# Drupal CLI Scaffold

Prefer Drush generators for standard boilerplate. Hand-writing scaffolds is the habit trap
this skill blocks.

## Procedure

1. **Identify the generator** - pick the matching `drush generate` machine name (module,
   controller, form-*, service, entity:*, plugin:*, test:*, …). If unsure which generator
   or which prompts it needs, run `lando drush generate <name> --help` or
   `lando drush generate <name> -vvv --dry-run` first. Do not invent a file tree by hand.
2. **Run non-interactive** - always
   `lando drush generate <name> --answers='{…}'` (or repeated `--answer=`). Interactive
   generate without answers is forbidden; prompts hang the agent.
3. **Verify** - confirm the expected files exist on disk (paths from the generator output
   or a quick listing). Do not assume success from a zero exit alone if no files appeared.
4. **Then hand-write** - only what the generator does not cover, or edits on top of the
   generated files (business logic, project-specific wiring, schema the generator skipped).

## Guardrails

- Do not create module / controller / form / service / entity / plugin / test **boilerplate**
  with the Write tool or by pasting a full skeleton. Generate first.
- Keep answers complete for every prompt the generator expects. Prefer `--answers` JSON
  when several values are needed.
- This is not a catalog of every DCG generator. Look up current generator names and prompt
  keys via Drush help/dry-run or Context7 when needed.
- After scaffolding, continue with the task's real work on the generated files.

## Done when

Generated files are on disk in the right module namespace, and any remaining work is clearly
post-scaffold (logic, tests content, config beyond what the generator emitted).
