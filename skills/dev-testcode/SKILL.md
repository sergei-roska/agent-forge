---
name: dev-testcode
description: >-
  Активируется при: TDD, Red→Green, VALID_RED, specs/<TICKET>.requirements.yml, scaffold
  tests/fixtures, implement feature against AC/FR. Предназначен для requirement-to-test
  TDD loop on a single ticket. НЕ активировать для: pre-PR aggregate verdict
  (→ dev-validatecode), shipping/PR/push (→ dev-shipcode), tracker status drafts
  (→ ticket-handoff), or Drush module boilerplate (→ drupal-cli-scaffold).
---

# Drupal Developer TDD & Scaffolding (`dev-testcode`)

Accelerate feature creation using Test-Driven Development without ever letting a test pass
that did not first fail for the right reason. This skill owns the Red→Green loop for a
single ticket's requirements; it does not own the pre-PR evidence gate (that is
`dev-validatecode`) or delivery (that is `dev-shipcode`).

Load [`../_shared/mcp-lane-preflight.md`](../_shared/mcp-lane-preflight.md) first. Resolve
the shared runtime rung only when runtime evidence is actually needed, and inspect test
capabilities separately via `drupal-testing` `inspect_test_environment` — runtime rungs and
test capabilities are orthogonal (see `New-MCP-Servers.md` §1A).

## Guardrails

- The requirement ledger is the source of truth. Load stable IDs, revision, provenance,
  actor, and expected behavior from `specs/<TICKET-ID>.requirements.yml`. Do not renumber,
  merge, or re-mint AC/FR — that happens once at `/start-ticket`, never here.
- `agent-inferred` requirements are proposals only. They cannot become mandatory test
  targets without recorded human confirmation.
- A meaningful Red is a skill decision, not a runner decision. `run_test` reports the
  technical outcome (`PASSED`, `ASSERTION_FAILED`, `COMPILE_ERROR`, `BOOTSTRAP_ERROR`,
  `ENVIRONMENT_ERROR`, `TIMEOUT`, `PROCESS_CRASH`); *you* decide `VALID_RED` only when an
  assertion failure matches the missing behavior the requirement describes. Compilation,
  bootstrap, environment, timeout, and unrelated-assertion failures are `INVALID_RED` — fix
  the harness, never the feature, until Red is meaningful.
- Never implement feature code before establishing `VALID_RED`, unless the task is
  explicitly regression repair with an already-failing reproducer (record that exception).
- Choose the cheapest sufficient test level per requirement (`Unit` < `Kernel` <
  `Functional` < `FunctionalJavascript`; JS runner where applicable). Do not reach for a
  Functional test when a Kernel test proves the behavior.
- If a required test capability or runtime rung is unavailable, the requirement is
  `BLOCKED` with the exact missing capability/rung named — never skipped, never fake-passed.
- Scaffolding is dry-run by default. `scaffold_test_skeleton` / `scaffold_test_fixtures`
  propose code; workspace writes are explicit and reviewed. Never write live content.
- Any affected surface with no selected test after reaching GREEN is explicit coverage
  risk. Record it; do not silently treat GREEN on the focused test as full coverage.
- Verify version-sensitive APIs (Drupal 10 vs 11, PHPUnit major) against current docs
  rather than hardcoding; this skill scaffolds tests, it does not freeze framework facts.

## Workflow

### 1. Load requirements
Read `specs/<TICKET-ID>.requirements.yml`: IDs, revision, provenance, actor, expected
behavior, mandatory/advisory status, and do-not-touch scope. Restate each requirement's
expected-failure contract before writing any test.

### 2. Inspect capabilities
Resolve the shared runtime rung only if runtime evidence is needed. Call `drupal-testing`
`inspect_test_environment` for independent Unit/Kernel/Functional/FunctionalJavascript/JS
and quality-analyzer states. Record missing prerequisites as capability facts.

### 3. Classify the changeset
Call `drupal-codebase-introspect` `classify_changeset` (`staged` / `worktree` / range) to
map intended or current changes to Drupal surfaces, and pick the cheapest sufficient test
level per requirement from those surfaces.

### 4. Scaffold
When entity/account state is required, propose fixtures with `scaffold_test_fixtures` from
normalized `drupal-content-model` evidence. Then propose the test via
`scaffold_test_skeleton` from ledger-backed AC/FR input. Review resolved dependencies,
suggested `$modules`/mocks, unresolved dynamic dependencies, and `requires_human_review`.

### 5. Write the test, establish Red
Write the approved test artifacts. Run the focused test with `run_test`; read the
`test_run_id` and normalized outcome. Classify: continue only on `VALID_RED`. On
`INVALID_RED`, repair the harness/fixtures and rerun.

### 6. Implement to Green
Write feature code (Twig, SDC, SCSS, PHP, routing, configuration, services). Rerun the
focused test until `GREEN`.

### 7. Regression & quality
Reclassify the final changeset (catch scope drift), then `select_tests_for_changeset` and
run the selected regression scope. Run applicable `run_quality_checks`. Retain the artifact
manifest and every referenced `test_run_id`. Flag any affected surface with no test.

## Report

Return Markdown unless the user names a file path. Include:

1. Test capability / runtime rung summary (available, degraded, unavailable)
2. Per-requirement: chosen test level, `test_run_id`(s), Red classification, GREEN status
3. Changeset classification (final) and any scope drift caught
4. Regression scope planned vs executed, quality-check results (new vs pre-existing)
5. Affected surfaces with no test (explicit coverage risk)
6. Requirements left `BLOCKED`/`NOT_RUN` with the exact missing capability/rung
7. Artifact manifest (paths, `test_run_id` references — never copied contents)

Never report a requirement as satisfied on a `GREEN` that was never a meaningful `VALID_RED`
first, and never promote a `BLOCKED` or untested surface to `PASS`.
