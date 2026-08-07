---
name: config-deploy-gate
description: >-
  Активируется при: pre-deploy config gate, cim readiness, active vs sync drift, config
  split risk, "можно ли импортировать конфиг", deployment risk, dirty config, recipe/split
  state before release. Предназначен для PASS/BLOCK drift gate without importing.
  Inconclusive = block. НЕ активировать для: site outage triage (→ incident-triage),
  pending hook_update_N (→ update-hook-safety / debug_update_state), implementing config
  changes, or equating clean gate with importer acceptance proof.
---

# Drupal Config Deploy Gate

Decide whether the config-drift gate passes without importing anything. Do not equate a
clean drift gate with proof that Drupal's config importer will accept the export.

Load [`../_shared/mcp-lane-preflight.md`](../_shared/mcp-lane-preflight.md) first. Prefer
a bootstrapped lane (`drupal-operations-debug` probe 1 succeeds) so
`drupal-config-intelligence` can read active storage. Without bootstrap, active-vs-sync
cannot be closed — treat coverage gaps as **block**, not pass.

## Guardrails

- Remain report-only. Do not run `config:import`, `cim`, partial imports, exports, cache
  clears, or config writes.
- Prefer `drupal-config-intelligence` tools over ad-hoc `drush` / filesystem guesses for
  config facts.
- There is no `drupal-db-ops` server. Do not call one or invent PDO mirrors of these tools.
- Treat sync-only / filesystem-fallback evidence (`source_of_truth: config_sync`,
  dependency `method: filesystem_fallback`, or `drift_count: null` with a warning) as
  inconclusive. For this gate, inconclusive means **block**.
- `detect_config_drift` accepts optional `prefix` (and shared noise args). The handler does
  **not** apply `offset` pagination — do not "page" drift with `offset`. Narrow with
  `prefix` only when the human scoped a subset, and state that remaining prefixes are
  unreviewed. Completeness for per-object tools comes from covering every drifted name.
- Never claim "no unexpected drift" when any required drift step was degraded, failed,
  empty-with-warning, or skipped. Never claim "safe to import" from this gate alone.
- Without bootstrap, explicitly state that split/recipe ownership and reliable
  `find_config_owner` cannot be closed. Do not invent owners.
- Establish installed Drupal major (10 vs 11) and target range only to label the report.
  Do not hardcode version-gated config APIs; verify volatile facts against current docs
  and the live site when they matter.
- HTTP probe is optional here unless the user also asks whether the site currently
  serves. Config gate questions are answered from bootstrap + config tools.

## Workflow

### 1. Resolve lane

1. Run preflight probe 1: `drupal-operations-debug` `debug_environment_summary`.
2. If it fails, record the error text. Do not label the whole environment down from this
   alone, but **cannot** run a full active-vs-sync gate — go to section 4 (degraded) and
   default verdict **block**.
3. If it succeeds: use full `drupal-config-intelligence`. Record `source_of_truth` /
   dependency `method` for every finding family.

### 2. Enumerate drift

1. Call `drupal-config-intelligence` `detect_config_drift` (optional `prefix` only when
   scoping). Expect envelope `data[]` items with `name` + `operation`, and/or a wrapper
   with `drift_count` / `warning` depending on handler path.
2. If `drift_count` is `null`, `data` is empty with a failure `summary`/`warnings`, or the
   tool errors: stop the gate with **block** and the failure text.
3. Build the working list of drifted config object names from the items. Do not classify
   from the summary string alone.

### 3. Diff, impact, ownership (bootstrap available)

For each drifted object (or a human-scoped subset when the list is huge — state the
subset and that remaining objects are unreviewed):

1. `diff_active_vs_sync` — concrete active vs sync change (`config_name` required;
   `include_patch` optional).
2. `analyze_config_impact` + `trace_config_dependencies` — dependents that import may
   create, update, or orphan. For deps: `config_name`, optional `max_depth` (default 3),
   `direction` `requires` | `required_by` | `both`.
3. `find_config_owner` — module/theme that provides default or installation config. Treat
   ownership as evidence only; it does not decide whether the intended delivery mechanism
   is sync config, a recipe, or an update hook. Confidence `0` / `unknown` is not a
   resolved owner.
4. `inspect_config_split_state` / `inspect_recipe_state` — mark split-managed or
   recipe-managed objects so they are not treated as ordinary unexpected drift.
5. Compare each object to the current changeset (git diff / ticket scope the user named).
   Classify:
   - **expected** — in the current changeset and matches the intended change
   - **unexpected** — active or sync differs outside that changeset
   - **split-managed** / **recipe-managed** — owned by split or recipe workflow
6. Any **unexpected** object blocks until a human rules on it.

### 4. Degraded path (bootstrap unavailable)

Use only what still works without active storage:

- `inspect_config_object` with `source: sync` (or `both`, accepting `active: null` +
  warning) — sync YAML only
- `trace_config_dependencies` — may return `method: filesystem_fallback` over sync;
  surface that as sync-only partial evidence

Do **not** claim active-vs-sync from:

- `detect_config_drift` when it returns `drift_count: null` / warning
- `diff_active_vs_sync` when active is unavailable
- `analyze_config_impact` / `summarize_deployment_risk` without a trustworthy drift set

Unavailable without bootstrap (fail outright — do not fake):

- Reliable active drift enumeration
- `find_config_owner` with meaningful confidence (filesystem-unaware path returns unknown)
- `inspect_config_split_state`
- `inspect_recipe_state`

Report those as open risks. A degraded run **cannot** rule out split-managed config or
name an owner. Default verdict: **block** (inconclusive), even if visible sync files look
quiet.

### 5. Validation coverage and closing verdict

1. Discover whether the project already has a configured, non-mutating config-import
   validator or dry-run gate. Do not install tooling. If present, run its real project
   command and record its result separately from drift classification. If absent or not
   runnable, report importer validation as an open coverage gap.
2. Call `summarize_deployment_risk` last when bootstrap worked. Treat it as input, not as
   a substitute for per-object classification or importer validation. Skip it on the
   degraded path rather than treating an empty/error envelope as "no risk."
3. Choose exactly one drift-gate verdict:
   - **drift-pass** — bootstrap available, no degraded/warning gaps on required drift
     steps, every object classified expected or acknowledged split/recipe, no unexpected
     drift
   - **block** — any unexpected drift, any required drift step degraded/failed/skipped,
     bootstrap unavailable, or human override needed
   - **inconclusive** — evidence incomplete for another reason, such as an undefined
     changeset. Treat deployment as blocked until resolved.
4. State importer validation independently as **passed**, **failed**, or **not checked**.
   `drift-pass` plus `not checked` is not a "safe to import" conclusion.

## Report

Return Markdown in the response, or write to a user-specified path only when asked. Do
not modify config or code.

Include:

- whether bootstrap probe succeeded and relevant `source_of_truth` / `method` values
- drift-gate verdict: drift-pass | block | inconclusive
- importer validation: passed | failed | not checked
- whether probe coverage was full or degraded
- table of drifted objects:

| Config name | Class | Diff summary | Dependents / impact | Owner | Split or recipe |
| --- | --- | --- | --- | --- | --- |

- unexpected items that require human ruling
- surfaces that could not be checked (owner, split, recipe, scoped prefixes, importer
  validation)
- `summarize_deployment_risk` summary verbatim or closely paraphrased when it ran
- recommended next step (restore bootstrap, expand changeset scope, hand to human) — not
  an import command

Never imply that config import was validated by drift analysis or by a run that never
read active storage.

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

- `specialist_id`: `config-deploy-gate`
- `verdict`: `PASS` | `FAIL` | `BLOCKED` | `DEGRADED` | `NOT_RUN` (aggregate precedence `FAIL` > `BLOCKED` > `PASS`; a degraded or non-executable check is never promoted to `PASS`). Map this skill's `block` / `inconclusive` outcomes to `BLOCKED`.
- `findings[]` — each with location, evidence, severity, and the `requirement_id` it bears on.
- `coverage_notes` — surfaces/requirements not fully evaluated and why (e.g. bootstrap unavailable, importer validation not checked).
- `artifact_path` — path under `qa/runs/<validation-run-id>/` where this specialist's detailed artifact was written.

Persist the artifact; do not collapse degraded coverage into success.
