# Roadmap: Proposed MCP Servers & Skills

This document outlines the lean architectural roadmap for AI-driven development, Test-Driven Development (TDD), and Code-Level QA in Drupal projects.

It balances rigorous verification (**Requirement → Evidence → Verdict**) with architectural pragmatism—avoiding server bloat by building upon the existing Agent Forge servers and their real MCP IDs.

---

## 1. Core Architectural Concepts

### A. Runtime Capability Rungs (Preflight Lanes)
Runtime availability follows the shared contract in `skills/_shared/mcp-lane-preflight.md`; individual skills must reference that contract rather than redefine it. These names are the actual MCP server IDs in `servers/`:
* **Rung 1 (Filesystem only):** `drupal-codebase-introspect`, sync/filesystem fallbacks from `drupal-config-intelligence`, and an already-available `local-memory-search` index can answer; no runtime state is assumed.
* **Rung 2 (Drupal bootstraps):** Drush-backed `drupal-operations-debug`, `drupal-config-intelligence`, `drupal-content-model`, `drupal-runtime-inspect`, and `drupal-render-theming` can answer. This does not prove that the site serves over HTTP.
* **Rung 3 (Site serves over HTTP):** Independent HTTP evidence is available. A successful Drupal bootstrap is not sufficient evidence for this rung.
* **Rung 4 (Browser observation available):** `web-observe-capture` can additionally provide DOM, layout, screenshot, and interaction evidence after HTTP reachability has been established.

There is no `drupal-db-ops` server in this repository. A separately connected database tool may provide explicit DB-only evidence when a workflow allows it, but skills must not invent that capability or treat it as an Agent Forge runtime rung.

Test execution capabilities are orthogonal to runtime rungs and are reported separately by `drupal-testing:inspect_test_environment`:

| Capability | Example prerequisite |
|---|---|
| `unit` | PHP, PHPUnit, autoloader |
| `kernel` | PHPUnit plus reachable `SIMPLETEST_DB` |
| `functional` | PHPUnit, test DB, and valid `SIMPLETEST_BASE_URL` |
| `functional_javascript` | Functional prerequisites plus compatible WebDriver/Chromedriver |
| `javascript` | Configured Vitest/Jest runner and dependencies |

*Rule:* If evidence required by an AC/FR is unavailable, the requirement is `BLOCKED` with the exact missing runtime rung or test capability—never skipped or fake-passed.

### B. Meaningful Red Phase (TDD)
The test runner reports technical execution outcomes; the `dev-testcode` skill determines whether a failure is a meaningful Red by comparing it with the expected failure contract for the AC/FR.

* **Execution outcome:** `PASSED`, `ASSERTION_FAILED`, `COMPILE_ERROR`, `BOOTSTRAP_ERROR`, `ENVIRONMENT_ERROR`, `TIMEOUT`, or `PROCESS_CRASH`.
* **TDD verdict:** `VALID_RED` only when an assertion failure matches the missing behavior described by the requirement; otherwise `INVALID_RED`, `GREEN`, or `NOT_RUN`.
* **Requirement verdict:** `PASS`, `FAIL`, `BLOCKED`, `DEGRADED`, or `NOT_RUN`.

The runner must not label an assertion as expected on its own: expectedness belongs to the skill's requirement-level reasoning.

### C. Strict Evidence Gate & Traceability Matrix
All feature validations must produce a Traceability Matrix. Non-executable or partial checks (`NOT_RUN`, `BLOCKED`, `DEGRADED`) can **never** be promoted to `PASS`.

| Requirement ID | Source | Actor | Code Mapping | Test Level | Runtime Evidence | Verdict | Gaps / Risk |
|---|---|---|---|---|---|---|---|
| PSP-123-AC-01 | Jira description | authenticated editor | `risk_overview_tabs.twig` | Functional | HTTP 200 + DOM assertion | `PASS` | None |
| PSP-123-AC-02 | Jira comment `10452` | anonymous | `_custom.scss:113` | Browser | Baseline diff @ 540px | `BLOCKED` | Browser driver offline |

Aggregate precedence is `FAIL` > `BLOCKED` > `PASS`: any failed requirement fails the gate; otherwise any required `BLOCKED`, `DEGRADED`, or `NOT_RUN` evidence blocks it; the gate passes only when every required requirement has sufficient passing evidence.

### D. Persistent Requirement Ledger & Provenance
Requirement IDs are minted once during `/start-ticket` and persisted separately from validation history:

```text
specs/<TICKET-ID>.md
specs/<TICKET-ID>.requirements.yml
qa/runs/<validation-run-id>/validation.json
qa/runs/<validation-run-id>/artifacts.json
```

* IDs use a stable ticket-scoped form such as `PSP-123-AC-01`; later requirement changes increment a revision or retire an ID rather than silently reusing it.
* Every requirement records its source (`ticket body`, structural field, comment ID, linked issue, attachment, user clarification, or `agent-inferred`) and fetch provenance.
* `agent-inferred` requirements are proposals and cannot become mandatory without human confirmation.
* The ledger stores requirement definitions; run-specific verdicts remain append-only validation artifacts so new evidence never overwrites history.
* Verdicts are keyed by `(requirement_id, revision)`. A revision bump never inherits the previous revision's verdict: the requirement counts as `NOT_RUN` for gate purposes until re-evidenced, while earlier verdicts stay readable as history. A retired ID is never re-minted.

Two run identifiers exist and must not be conflated:

* `validation_run_id` identifies one orchestration run. It is owned by the skill layer and scopes `qa/runs/<validation-run-id>/`.
* `test_run_id` identifies one runner execution. It is owned by `drupal-testing` and scopes that server's configured artifact directory.

One `validation_run_id` contains zero or more `test_run_id` values. `collect_test_artifacts` accepts only a `test_run_id`; validation artifacts reference test runs by ID instead of copying their contents.

### E. Deterministic Changeset & Regression Routing
`dev-validatecode` must not choose specialist skills or regression scope by intuition. The execution contract requires two deterministic stages:

1. Classify the Git changeset into Drupal surfaces and compare it with the implementation spec's allowed and do-not-touch scope.
2. Select tests from changed symbols/modules and known references, returning both runnable tests and affected surfaces for which no test exists.

Every routing decision records evidence, confidence, and unsupported dynamic references. A missing test for an affected surface is explicit coverage evidence and may trigger model escalation under `spec-model-selection.md`.

### F. Run Context & Budget Disclosure
Preflight state is reused within one orchestration run through `qa/runs/<validation-run-id>/preflight.json`, keyed by project root, environment/container identity, DB connection fingerprint, an environment-affecting file fingerprint, and timestamps. It is not a cross-server global cache.

The environment-affecting fingerprint covers only paths that can change a capability answer: `composer.json` / `composer.lock`, `*.info.yml`, `*.services.yml`, `settings*.php` and local settings overrides, `phpunit.xml*`, JS runner dependency manifests, container/env definitions, and `config/sync` when a config import is performed. Ordinary source edits inside a Red/Green loop (test files, PHP logic, Twig, SCSS) do not invalidate the snapshot. A worktree-wide diff fingerprint is explicitly rejected: it would invalidate preflight on every write and collapse the probe-once rule in exactly the loop the rule exists to serve.

The snapshot becomes stale after a change to a fingerprinted path, `composer install/update`, config import, database restore, container restart, branch switch, or other recorded environment mutation. Skills rerun only the invalidated probes.

Validation plans must record planned and executed scope, elapsed/time budget, omitted tests or specialists, execution mode and sequence order, and the effect on the verdict. Specialist skills execute in isolated child contexts (subagent per specialist) to prevent context degradation and order-dependent variance. Each specialist receives only its target changeset slice and requirement scope, returning a compact per-specialist artifact. There is no hard cap on specialist count because subagent context isolation prevents context degradation. If budget exhaustion prevents a mandatory check, that requirement is `BLOCKED`, not silently capped or passed.

---

## 2. Lean MCP Server Extensions

Instead of creating fragmented servers for tasks Drupal handles natively, we extend existing servers and add **one required** focused server, `drupal-testing`. The optional `drupal-sandbox` remains a separate controlled-mutation boundary and is not required for ordinary TDD or read-only validation.

### `drupal-testing` (QA & Test Execution)

The implementation lives at `servers/drupal-testing`, uses MCP server ID `drupal-testing`, and is written in TypeScript like the other servers in this monorepo.
* **Rationale:** Drupal's test framework (`KernelTestBase`, `FunctionalTestBase`) already manages isolated disposable databases natively via `$this->databasePrefix` / `SIMPLETEST_DB`. The server focuses on capability inspection, execution, bounded scaffolding, and normalized artifact capture rather than replacing Drupal's test lifecycle.
* **Proposed Tools:**
  * `inspect_test_environment`: Validates runner configuration and returns independent capability states for Unit, Kernel, Functional, FunctionalJavascript, JavaScript, and configured quality analyzers. It reports missing prerequisites and does not redefine the shared runtime rung.
  * `discover_tests`: Scans custom and optionally contrib modules for test classes, methods, groups, runner type, test level (`Unit`, `Kernel`, `Functional`, `FunctionalJavascript`, Vitest/Jest), and explicit source/module associations.
  * `select_tests_for_changeset`: Accepts normalized changeset classifications and supported reference edges, then returns focused tests, module-level fallback suites, selection rationale, confidence, estimated cost, and affected surfaces with no known tests. It never claims completeness across unsupported dynamic references.
  * `scaffold_test_skeleton`: Produces a proposed PHPUnit or JS test skeleton from ledger-backed AC/FR input. It returns resolved dependencies, suggested `$modules` and mocks, unresolved dynamic dependencies, confidence, and `requires_human_review`. Default mode is non-writing/dry-run; workspace writes must be explicit.
  * `scaffold_test_fixtures`: Accepts normalized `drupal-content-model` evidence for bundles, required fields, allowed values, reference targets, translations, revisions, owners, and moderation state to propose valid entity/account fixture code. Dynamic defaults and unresolved dependencies remain explicit; the tool does not create live content.
  * `run_test`: Executes an allowlisted project runner target and returns a `test_run_id`, normalized execution outcome, command metadata, timing, exit code, and bounded failure details. It classifies technical failures but does not decide whether Red was expected.
  * `run_quality_checks`: Runs configured read-only project checks such as PHPCS (`Drupal`, `DrupalPractice`), PHPStan/phpstan-drupal, Drupal Check or Rector dry-run, Twig CS, ESLint, Stylelint, Composer validation, and audit when available. Results separate `new_or_changed_findings` from `affected_existing_findings`; missing tools, baselines, network, or unverified scope are explicit. Autofix tools such as PHPCBF are outside this operation.
  * `collect_test_artifacts`: Reads artifacts for a specific `test_run_id`: PHPUnit XML, bounded stack traces, command stdout/stderr, watchdog evidence captured before test teardown, browser screenshots/traces, selected-scope manifest, quality reports, and SQL logs when instrumentation exists. It returns an artifact manifest and explicit unavailable sources.

* **Cross-Server Boundary:**
  * MCP servers do not call one another directly. The skill/orchestrator calls the owning server and passes normalized evidence into `drupal-testing`.
  * `select_tests_for_changeset` accepts the normalized output of `drupal-codebase-introspect:classify_changeset` and `drupal-codebase-introspect:trace_code_references`.
  * `scaffold_test_fixtures` accepts normalized content-model evidence collected from `drupal-content-model`.
  * Missing upstream evidence is returned as a coverage limitation or unresolved dependency; it is never silently reconstructed or promoted to complete evidence.

* **Run Lifecycle & Safety:**
  * Every run records project root, commit hash when available, runner/version, start/end timestamps, test selector, random seed when supported, the calling `validation_run_id` when supplied, and environment capability snapshot.
  * Artifact paths are scoped beneath a configured artifact directory; retention, maximum sizes, timeout behavior, and cleanup are explicit.
  * Secrets, credentials, cookies, tokens, and sensitive test data are redacted from returned output and persisted artifacts.
  * Test DB mutation is limited to the test framework's disposable namespace. The server must reject targets that resolve to an unapproved shared or production database.

### Enhancements to Existing Servers (Avoiding Server Bloat)
* **`drupal-operations-debug`**: Add `inspect_runtime_logs`, implemented without requiring Drupal bootstrap. Environment adapters may inspect CLI PHP, PHP-FPM, webserver, or container stderr sources for Lando, DDEV, Docker, and local PHP. Missing access returns `LOG_SOURCE_UNAVAILABLE`; it must never be reported as a clean log.
* **`drupal-codebase-introspect`**: Add `classify_changeset` with explicit modes (`staged`, `worktree`, or base/head range), rename/delete/untracked handling, changed-line metadata, Drupal surface classes, and required/optional specialist routes. It reports the classification facts; the skill compares them with spec scope and do-not-touch rules.
* **`drupal-codebase-introspect`**: Add `trace_code_references` for deterministic blast-radius edges across supported PHP symbols, service IDs, routes, config keys, templates, libraries, migrations, and SDC identifiers. Results include edge evidence, source location, confidence, unsupported dynamic references, and bounded-coverage warnings rather than claiming a complete dependency graph.
* **`web-observe-capture`** (located at `/home/sr/Projects/Workspace/agent-forge/servers/web-observe-capture`): Extend session opening with an explicit Actor contract. Anonymous remains the default. On approved local/disposable environments, UID-based, `drush uli`, or ephemeral-role authentication is permitted. On approved shared non-production environments, authentication is restricted to pre-provisioned QA accounts resolved via secret references (environment/secret key names, never raw credentials). Production authenticated sessions are strictly prohibited. Credentials, tokens, cookies, one-time login URLs, and storage state are never returned or logged. Session metadata records actor type, role, and identity provenance (`anonymous`, `ephemeral_account`, or `preprovisioned_account`). When a required actor is unavailable, traceability records distinguish `DRIVER_UNAVAILABLE`, `ENVIRONMENT_NOT_ALLOWLISTED`, and `ACCOUNT_NOT_CONFIGURED`.
* **`web-observe-capture`**: Add `compare_screenshot_baseline` with viewport/actor matching, perceptual tolerance, baseline provenance, browser/platform metadata, deterministic rendering controls where available, and current/baseline/diff artifacts. A screenshot without comparison is manual-review evidence and cannot independently produce an automated `PASS`.

### Controlled-Mutation Sandbox (Separate Safety Boundary)
Database restore must not be added to any read-only inspection server or generic database connector. A separate optional `drupal-sandbox` server may provide:

* `create_snapshot`: Writes an opaque dump to the protected artifact area without returning or reading SQL contents.
* `create_disposable_clone`: Creates an isolated database/environment identified by `sandbox_id`.
* `restore_disposable_clone`: Restores only a target created and fingerprinted by the same sandbox service.
* `destroy_disposable_clone`: Removes the isolated clone with explicit target confirmation.
* `inspect_sandbox_state`: Reports ownership, target fingerprint, timestamps, retention, and restore eligibility.

All sandbox mutations require explicit approval, environment allowlisting, PII-aware storage/retention, and cleanup. Shared or production targets are rejected. Update-hook and config-import execution evidence is valid only against an identified disposable clone or another explicitly approved restorable environment.

---

## 3. Consolidated Custom Skills

Instead of fragmenting workflow into dozens of micro-skills, we group operations into 3 primary developer skills:

### 1. `dev-testcode` (Developer TDD & Scaffolding)
* **Description:** Accelerates feature creation using Test-Driven Development while preserving a requirement-to-test contract.
* **Workflow:**
  1. Load stable requirement IDs, revision, provenance, actor, and expected behavior from `specs/<TICKET-ID>.requirements.yml`; do not independently renumber AC/FR.
  2. Resolve the shared runtime rung only when runtime evidence is needed, then inspect independent test capabilities with `drupal-testing:inspect_test_environment`.
  3. Classify the intended or current changeset with `drupal-codebase-introspect:classify_changeset` and select the cheapest sufficient test level for each requirement.
  4. Use `scaffold_test_fixtures` when entity/account state is required, then scaffold a proposed test via `scaffold_test_skeleton`.
  5. Review unresolved dependencies and write the approved test artifacts.
  6. Run the focused test and classify the technical outcome. Continue only when the skill can establish `VALID_RED`; compilation, bootstrap, environment, timeout, or unrelated assertion failures are `INVALID_RED`.
  7. Write feature code (Twig, SDC, SCSS, PHP, routing, configuration, or services).
  8. Rerun the focused test until `GREEN`, classify the resulting changeset again, select and execute the regression scope, run applicable quality checks, and retain the artifact manifest. Any affected surface with no selected test remains explicit coverage risk.

### 2. `dev-validatecode` (Code QA & Evidence Gate)
* **Description:** Pre-PR self-check and Code-Level QA orchestrator. It owns requirement traceability and the aggregate verdict while delegating specialized analysis to existing skills.
* **Workflow:**
  1. Load the persistent requirement ledger, current revisions, and fetch provenance; map each requirement and actor to implementation objects, test targets, and required evidence.
  2. Resolve the shared runtime rung and test capabilities once; persist the run context and record unavailable or degraded surfaces.
  3. Call `drupal-codebase-introspect:classify_changeset`, compare every changed file/surface with the spec's allowed and do-not-touch scope, and block on an unexplained scope violation.
  4. Call `trace_code_references`, `discover_tests`, and `select_tests_for_changeset`; record focused tests, fallback suites, estimated cost, confidence, unsupported dynamic references, and affected surfaces with no test.
  5. Run `run_quality_checks` and the selected automated regression scope. Report planned versus executed scope and every budget-driven omission.
  6. Route classified surfaces to existing specialist skills where applicable:

| Change surface | Specialist skill |
|---|---|
| Configuration and deployment drift | `config-deploy-gate` |
| Update and post-update hooks | `update-hook-safety` |
| Twig, SDC, render paths, and libraries | `render-path-debugger` |
| Access decisions and cacheability | `cacheability-access-auditor` |
| EntityQuery correctness | `entity-query-analyzer` |
| Query/runtime performance | `query-performance-investigator` |
| Reference and dependency impact | `reference-blast-radius` |

  7. Execute selected specialists in isolated child contexts (subagents) with focused changeset slices and requirement IDs. Persist compact per-specialist artifacts, recording execution mode and sequence order in the report. Merge findings without hiding coverage limitations or changing confidence classifications.
  8. For browser evidence, require an explicit Actor and either machine-comparable DOM/assertion evidence or a baseline comparison. A capture-only screenshot is marked for manual review.
  9. Generate `code-validation-report.md` with the provenance-aware Traceability Matrix, changeset classification, selected/executed regression scope, quality results, artifact manifest, aggregate verdict, residual risks, and required human decisions.

### 3. `incident-triage` (Enhanced Diagnostic & Bug-Where)
* **Description:** Enhances the existing skill to isolate runtime errors and test failures by correlating watchdog, non-bootstrap runtime logs, `test_run_id` artifacts, route/render evidence, and supported static reference edges. It reports ranked hypotheses with confirming and falsifying evidence; it does not present likelihood alone as root-cause proof.

### Delivery Integration Skills (Project-Policy Layer)
These skills close the delivery loop but remain separate from generic Drupal validation because branch, PR, tracker, and CI policies vary by project.

#### `ticket-handoff`
* Reads the final validation artifact and drafts a concise Jira update containing requirement verdicts at their current revision, blockers, the `validation_run_id`, artifact/PR links, and residual human decisions.
* Jira comments, transitions, assignments, and link creation are external writes and require explicit user approval.

#### `dev-shipcode`
* Reads project policy (for example `AGENTS.dist.md`) to validate the base branch, required PR targets, changed-scope boundaries, commit/PR description contents, and project-specific reminders such as dual PRs.
* Adds CI as an independent evidence source after a branch/PR exists. A local `PASS` cannot override a failing or missing mandatory CI run; CI status, workflow URL, commit SHA, and failed jobs are recorded in the delivery verdict.
* VCS pushes, PR creation, comments, transitions, merges, and reruns remain explicit external actions and are never implied by local validation.

---

## 4. End-to-End Execution Contract

1. **Persist Requirements at Intake:** `/start-ticket` mints stable ticket-scoped IDs, records requirement provenance, revision, and actor expectations, and writes `specs/<TICKET-ID>.requirements.yml`. Later skills consume this ledger rather than renormalizing IDs.
2. **Create Run Context:** Allocate the `validation_run_id`, reuse the shared runtime preflight, separately inspect test/quality capabilities, and persist the environment fingerprint and budget plan.
3. **Classify the Changeset:** Run `classify_changeset` for the approved Git mode/range, compare it with allowed and do-not-touch scope, and identify mandatory/optional specialist routes.
4. **Map Impact and Select Tests:** Link requirements to code/config/content/render surfaces, trace supported references, discover/select focused tests and fallback suites, and list affected surfaces with no known coverage.
5. **Select Evidence:** Choose the cheapest sufficient test level, fixture plan, quality analyzers, browser actor, and specialist audits for each requirement. Static evidence cannot substitute for required HTTP or browser behavior.
6. **Establish Meaningful Red:** Scaffold and execute focused tests; implementation begins only after `VALID_RED`, unless the task is explicitly characterized as regression repair with an already failing reproducer.
7. **Implement and Reach Green:** Make the scoped change, reach `GREEN` on focused tests, then reclassify the final changeset to catch scope drift.
8. **Run Regression and Quality Scope:** Execute selected tests and read-only quality checks. Record planned/executed scope, duration, baseline effects, untested surfaces, and all omissions.
9. **Run Independent Gates:** Execute classified specialist checks (`config-deploy-gate`, `update-hook-safety`, etc.) in isolated child contexts (subagents) with input payload `{ validation_run_id, requirement_ids, changeset_slice }`, returning a compact output contract `{ specialist_id, verdict, findings, coverage_notes, artifact_path }`. Record execution mode, sequence order, and individual artifacts without collapsing degraded coverage into success.
10. **Build Traceability:** Attach requirement source, revision, actor, code locations, execution outcomes, runtime/browser evidence, referenced `test_run_id` values, specialist findings, CI evidence when available, and coverage gaps.
11. **Aggregate Verdict:** Apply `FAIL` > `BLOCKED` > `PASS`. Verdicts from a superseded requirement revision, missing mandatory tests, unavailable actors (distinguishing `DRIVER_UNAVAILABLE`, `ENVIRONMENT_NOT_ALLOWLISTED`, and `ACCOUNT_NOT_CONFIGURED`), unreviewed scope violations, budget-exhausted checks, capture-only visual evidence, and missing mandatory CI all block the relevant gate.
12. **Persist and Deliver:** Write validation, artifact, preflight, and specialist manifests. When requested, hand them to `ticket-handoff` and project-policy `dev-shipcode`; external Jira/VCS/PR actions still require explicit approval.

### Completion Criteria
A workflow is complete only when every requirement has a persistent ID, source, actor where relevant, verification method, and an explicit verdict recorded against its current revision; the final changeset matches approved scope; selected regression and quality coverage is recorded; all required changed surfaces were evaluated or marked unavailable; artifact provenance is preserved; mutations stayed within approved disposable scope; and no unresolved mandatory evidence is silently omitted.

---

## 5. Required Companion Specification Updates

This roadmap introduces contracts that must also be reflected in their governing documents before the flow is considered implemented:

* **`spec-start-ticket.md`:** In `spec` mode, write both the implementation spec and requirement ledger. In `plan` mode, either persist the approved ledger before execution or explicitly add a materialization step, resolving the current `no file is created` rule. Include requirement IDs, provenance, actor expectations, mandatory/advisory status, revision, and do-not-touch scope.
* **`spec-model-selection.md`:** Treat counts from `classify_changeset` and `select_tests_for_changeset` as measured inputs for cross-subsystem, blast-radius, missing-test, and long-session escalation triggers.
* **`AGENTS.dist.md`:** Route required PHPCS and test checks through `run_quality_checks` / `run_test` when available, retaining project CLI fallback. Keep branch and dual-PR rules in the project-policy `dev-shipcode` layer.
* **`docs/CICD_AND_CODE_REVIEW.md`:** Replace implied screenshot comparison with the explicit baseline comparison contract, actor provenance, CI evidence ingestion, and artifact/verdict semantics.

These companion specifications govern the consuming project workflow, not the standalone `drupal-testing` server. If a companion document is absent from this repository, its behavior must not be invented; the server contract in this roadmap can still be implemented and tested independently, while end-to-end skill integration remains incomplete until the relevant project-policy documents are aligned.
