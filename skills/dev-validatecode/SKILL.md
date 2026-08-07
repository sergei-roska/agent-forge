---
name: dev-validatecode
description: >-
  Активируется при: pre-PR check, code validation, Traceability Matrix, evidence gate,
  code-validation-report, before opening a PR, specialist routing for classified surfaces.
  Предназначен для aggregate requirement verdict + specialist orchestration (no fixes).
  НЕ активировать для: TDD Red→Green implementation (→ dev-testcode), shipping/PR creation
  (→ dev-shipcode), tracker drafts (→ ticket-handoff), or standalone specialist-only tasks
  when not producing an aggregate gate.
---

# Drupal Code QA & Evidence Gate (`dev-validatecode`)

Own the aggregate verdict for a ticket's requirements before a PR exists. This skill maps
every requirement to evidence and applies a strict gate; it delegates deep per-surface
analysis to specialist skills running as isolated subagents, and it never fabricates or
promotes missing evidence.

Load [`../_shared/mcp-lane-preflight.md`](../_shared/mcp-lane-preflight.md) first. Resolve
the shared runtime rung and test capabilities once, persist the run context, and reuse it
across the run (see `New-MCP-Servers.md` §1F).

## Guardrails

- **Aggregate precedence is `FAIL` > `BLOCKED` > `PASS`.** Any failed requirement fails the
  gate; otherwise any required `BLOCKED`/`DEGRADED`/`NOT_RUN` evidence blocks it; the gate
  passes only when every required requirement has sufficient passing evidence. A
  non-executable or partial check can **never** be promoted to `PASS`.
- Requirement verdicts are keyed by `(requirement_id, revision)`. A revision bump makes the
  requirement `NOT_RUN` until re-evidenced; never inherit a prior revision's verdict.
- Do not choose specialists or regression scope by intuition. Routing is deterministic:
  classify the changeset, then select tests from changed symbols/modules and supported
  reference edges. Every routing decision records evidence, confidence, and unsupported
  dynamic references.
- Static evidence cannot substitute for required HTTP or browser behavior. A capture-only
  screenshot is manual-review evidence and cannot independently produce an automated `PASS`.
- Two run IDs must not be conflated: this skill owns `validation_run_id` (scoping
  `qa/runs/<validation-run-id>/`); `drupal-testing` owns `test_run_id`. Reference test runs
  by ID; never copy their contents.
- Specialists run in isolated child contexts (one subagent per specialist), each receiving
  only its changeset slice and requirement scope. Merge findings without hiding coverage
  limitations or downgrading a specialist's confidence classification.
- Budget exhaustion that prevents a mandatory check makes that requirement `BLOCKED`, never
  silently capped or passed. Record planned vs executed scope and every omission.
- Remain a validator. Do not implement fixes, import config, run updates, push, or open PRs
  here — those belong to `dev-testcode`, the specialists' own remediation guidance, or
  `dev-shipcode`.

## Workflow

### 1. Load the ledger
Read the persistent requirement ledger, current revisions, and fetch provenance. Map each
requirement and actor to implementation objects, test targets, and required evidence.

### 2. Establish run context
Resolve the shared runtime rung and test capabilities once; persist
`qa/runs/<validation-run-id>/preflight.json` and the budget plan. Record unavailable or
degraded surfaces.

### 3. Classify & scope-check
Call `drupal-codebase-introspect` `classify_changeset`. Compare every changed file/surface
against the spec's allowed and do-not-touch scope. **Block on an unexplained scope
violation.**

### 4. Map impact & select tests
Call `trace_code_references`, `discover_tests`, and `select_tests_for_changeset`. Record
focused tests, fallback suites, estimated cost, confidence, unsupported dynamic references,
and affected surfaces with no test.

### 5. Run regression & quality
Run `run_quality_checks` and the selected automated regression scope. Report planned vs
executed scope and every budget-driven omission. Separate new/changed findings from
pre-existing ones.

### 6. Route specialists (structured subagent contract)
Route classified surfaces to specialist skills, executing each as an isolated subagent with
input `{ validation_run_id, requirement_ids, changeset_slice }` and expecting output
`{ specialist_id, verdict, findings, coverage_notes, artifact_path }`:

| Change surface | Specialist skill |
|---|---|
| Configuration and deployment drift | `config-deploy-gate` |
| Update and post-update hooks | `update-hook-safety` |
| Twig, SDC, render paths, and libraries | `render-path-debugger` |
| Access decisions and cacheability | `cacheability-access-auditor` |
| EntityQuery correctness | `entity-query-analyzer` |
| Query/runtime performance | `query-performance-investigator` |
| Reference and dependency impact | `reference-blast-radius` |

Persist each compact per-specialist artifact under `qa/runs/<validation-run-id>/`. Record
execution mode and sequence order. There is no hard cap on specialist count — subagent
isolation prevents context degradation.

### 7. Browser evidence
For browser evidence, require an explicit Actor (`open_page_session`) and either
machine-comparable DOM/assertion evidence or a `compare_screenshot_baseline` result. Record
actor provenance and distinguish `DRIVER_UNAVAILABLE` / `ENVIRONMENT_NOT_ALLOWLISTED` /
`ACCOUNT_NOT_CONFIGURED` when an actor is unavailable. A capture-only screenshot is
manual-review only.

### 8. Aggregate & report
Apply `FAIL` > `BLOCKED` > `PASS`. Generate `code-validation-report.md`.

## Report — `code-validation-report.md`

Include:

1. Provenance-aware **Traceability Matrix** (Requirement ID | Source | Actor | Code Mapping
   | Test Level | Runtime Evidence | Verdict | Gaps/Risk), keyed by `(requirement_id,
   revision)`
2. Changeset classification and scope-check result (allowed / do-not-touch / violations)
3. Selected vs executed regression scope, and quality results (new vs pre-existing)
4. Per-specialist results `{ specialist_id, verdict, findings, coverage_notes,
   artifact_path }`, with execution mode and sequence order
5. Browser evidence with actor provenance, or the exact actor-unavailability code
6. Artifact manifest (referenced `test_run_id` values, specialist artifacts, preflight)
7. **Aggregate verdict** with the precedence reasoning shown
8. Residual risks and required human decisions

Never present likelihood as proof, never collapse a specialist's degraded coverage into
success, and never emit an aggregate `PASS` while any required requirement is `BLOCKED`,
`DEGRADED`, `NOT_RUN`, or backed only by capture-only visual evidence.
