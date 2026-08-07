# Implementation Plan - Proposed MCP Servers & Skills Roadmap

This plan outlines the implementation steps to realize the architectural roadmap detailed in [New-MCP-Servers.md](file:///home/sr/Projects/Workspace/agent-forge/New-MCP-Servers.md). It covers server extensions, consolidated custom skills development, companion specs, and verification procedures.

> [!NOTE]
> **Revision history:** This plan was originally drafted by Gemini. It has been checked against the current state of the repository (commit `b79dea8`, plus one uncommitted working-tree change) and corrected in six places where the draft was stale, imprecise, or contradicted the source roadmap. Each correction is called out inline with a `> [!WARNING]` block at the point it applies. Three of the six corrections raised open decisions; those have since been resolved by the user (see below) and the plan is now unblocked for handoff:
> - **Phase 3 companion docs** → build as clearly-labeled templates inside agent-forge (not as live authoritative specs).
> - **`drupal-sandbox`** → in scope for this plan, shipped disabled-by-default behind an explicit opt-in config gate.
> - **`dev-validatecode` specialist contract** → modify all 7 specialist skills to natively accept/emit the structured contract, rather than wrapping them.

## Summary of Corrections vs. the Original Draft

1. **`drupal-testing` is not pending work — it already ships all 8 tools**, with tests and a published npm package. The draft's Phase 1 item ("Implement and verify all 8 specified MCP tools") describes work that is already done. `New-MCP-Servers.md:99` itself says the implementation "lives at `servers/drupal-testing`" (present tense) — it documents an existing contract, not a future build.
2. **`web-observe-capture`'s two roadmap items are already coded in the working tree, but as non-functional stubs**, and that code is currently *uncommitted*. `compare_screenshot_baseline` hardcodes `verdict: 'PASS'` / `match: true` / `diff_percentage: 0.0` without reading the baseline file or running any pixel comparison — no image-diff library is even a dependency. This is exactly the "fake-passed" evidence the roadmap prohibits. The Actor contract addition is metadata tagging only (`actor_type`/`actor_id` stored on the session) with no authentication driver, no environment allowlist check, and none of the required `DRIVER_UNAVAILABLE` / `ENVIRONMENT_NOT_ALLOWLISTED` / `ACCOUNT_NOT_CONFIGURED` distinctions. The draft treats this as an "extend" task; it needs to be treated as "replace the stub with a real implementation," or the fake evidence ships silently.
3. **The two new `drupal-codebase-introspect` tools are contract-constrained by an existing consumer**, not free-form. `servers/drupal-testing/src/contracts/types.ts:57` and `:65` already define `ChangesetItem` and `ReferenceEdge` — `select_tests_for_changeset` is already written against those shapes. `classify_changeset` and `trace_code_references` must emit exactly those shapes, not a shape designed independently. There's also a naming collision risk with the existing `trace_runtime_to_code` tool (`codeTools.ts:239`) that the draft doesn't mention.
4. **`dev-validatecode`'s specialist-routing step silently assumes seven existing skills are plug-and-play; they are not.** `config-deploy-gate`, `update-hook-safety`, `render-path-debugger`, `cacheability-access-auditor`, `entity-query-analyzer`, `query-performance-investigator`, and `reference-blast-radius` are free-form prose skills today — none of them reference `validation_run_id`, `specialist_id`, `requirement_ids`, or `changeset_slice`. Routing to them under the structured subagent contract in `New-MCP-Servers.md` §4 step 9 requires modifying all seven. The draft lists zero changes to them. **Resolved:** all seven will be modified to natively support the contract (see Phase 2).
5. **Phase 3 (companion specs) contradicts the source document it's implementing.** `spec-start-ticket.md`, `spec-model-selection.md`, `AGENTS.dist.md`, and `docs/CICD_AND_CODE_REVIEW.md` do not exist anywhere in this repository (confirmed by grep — the only hits are the two planning documents themselves). `New-MCP-Servers.md`'s closing paragraph is explicit: *"If a companion document is absent from this repository, its behavior must not be invented... end-to-end skill integration remains incomplete until the relevant project-policy documents are aligned."* These are described throughout the roadmap as **consuming-project policy files** (the `dev-shipcode`/`ticket-handoff` "Project-Policy Layer" section, and the per-ticket `specs/<TICKET-ID>.md` paths) — not agent-forge repo files. The draft marks all four `[NEW]` at the agent-forge root/`docs/` and would fabricate them as if they were live authoritative specs. **Resolved:** build them as explicitly-labeled templates inside agent-forge instead (see Phase 3) — not asserted as the real, in-force spec for any project.
6. **The new `drupal-sandbox` server is scoped as "create the tools" but skips this repo's actual server-onboarding mechanics**: every server needs a `server.manifest.json` (id, prohibitions, related servers — see `servers/drupal-testing/server.manifest.json`), a README, `@drupal-forge/server-*` package naming, wiring into `scripts/export-standalone.mjs` (which special-cases external deps per server id) and `scripts/verify-standalone.mjs`, and an entry in the root `README.md` server table / npm install list / unified MCP config block. None of this is in the draft. **Resolved:** stays in scope for this plan, shipped disabled-by-default (see Phase 1).

---

## User Review Required

> [!IMPORTANT]
> - All external write operations (Jira comments/transitions, VCS pushes, PR creation) require explicit user approval.
> - Evidence gates strictly enforce aggregate precedence: `FAIL` > `BLOCKED` > `PASS`. Non-executable or blocked checks cannot be promoted to `PASS`.
> - `drupal-sandbox` performs disposable-clone create/restore/destroy against a database. Even scoped to disposable clones, this is the highest-blast-radius component in this plan. **Decision:** in scope for this plan, but every mutation tool ships disabled by default behind an explicit opt-in config gate (mirroring `drupal-testing`'s `.drupal-testing.json` pattern) — enabling it on a real project is a separate, later decision, not part of "implement the server."
> - Phase 3 companion documents (`spec-start-ticket.md`, `spec-model-selection.md`, `AGENTS.dist.md`, `docs/CICD_AND_CODE_REVIEW.md`) describe a *consuming project's* policy, not agent-forge's. **Decision:** build them as explicitly-labeled templates inside agent-forge (not asserted as a live, in-force spec for any real project) — see Phase 3 below for exact placement and labeling.

## Proposed Changes

---

### Phase 1: Core MCP Server Extensions

#### [VERIFY ONLY] [drupal-testing](file:///home/sr/Projects/Workspace/agent-forge/servers/drupal-testing)

> [!WARNING]
> **Correction:** All 8 tools already exist, are tested, and are published (`@drupal-forge/server-testing`, commit `b79dea8`). There is no implementation work here. Re-scoped from "implement" to "verify."

- Confirm the 8 tools (`inspect_test_environment`, `discover_tests`, `select_tests_for_changeset`, `scaffold_test_skeleton`, `scaffold_test_fixtures`, `run_test`, `run_quality_checks`, `collect_test_artifacts`) match the contract in `New-MCP-Servers.md` §2 — spot check already done, no discrepancies found.
- No code changes expected. If Phase 1's new `classify_changeset` / `trace_code_references` tools (below) are added, re-run `servers/drupal-testing/tests/selection-scaffolding.test.ts` against real (not hand-built) evidence from those tools to confirm the shapes actually line up in practice, not just at the type level.

#### [MODIFY] [drupal-operations-debug](file:///home/sr/Projects/Workspace/agent-forge/servers/drupal-operations-debug)
- Implement `inspect_runtime_logs` (genuinely new — confirmed absent from `src/tools/debugTools.ts`, which currently exposes 9 `debug_*` tools).
- Environment adapters for CLI PHP, PHP-FPM, webserver, and container stderr sources (Lando, DDEV, Docker, local PHP), per `New-MCP-Servers.md` §2.
- Missing access returns `LOG_SOURCE_UNAVAILABLE`, never a silently-clean log.
- Update `skills/_shared/mcp-lane-preflight.md`'s server table to mention this tool, and update `skills/incident-triage/SKILL.md` (already loads the shared preflight file correctly) to correlate it once available — this is the dependency Phase 2's `incident-triage` update needs.

#### [MODIFY] [drupal-codebase-introspect](file:///home/sr/Projects/Workspace/agent-forge/servers/drupal-codebase-introspect)
- Implement `classify_changeset` (Git mode/range classification into Drupal surface classes) and `trace_code_references` (deterministic reference tracing). Confirmed genuinely absent — current tools are `list_custom_modules`, `find_hook_implementations`, `find_service_definitions`, `find_event_subscribers`, `find_plugin_classes`, `find_form_classes`, `find_controller_handlers`, `find_preprocess_functions`, `find_drush_commands`, `trace_runtime_to_code`, `summarize_code_inventory`.

> [!WARNING]
> **Correction (contract source):** `classify_changeset` output items must conform to the `ChangesetItem` interface already defined at `servers/drupal-testing/src/contracts/types.ts:57` (`{ path, status?, surfaces[], changed_symbols[], changed_lines[] }`), and `trace_code_references` edges must conform to `ReferenceEdge` at `:65` (`{ source, target, edge_type, confidence?, evidence? }`). `select_tests_for_changeset` is already implemented against these exact shapes — treat them as the fixed contract to build to, not something to design independently.

> [!WARNING]
> **Correction (naming collision):** An existing tool `trace_runtime_to_code` (`codeTools.ts:239`) already does reference tracing from a different direction (runtime → code). Document the distinction from the new `trace_code_references` explicitly in both tools' descriptions so a caller doesn't reach for the wrong one.

#### [REPLACE STUB] [web-observe-capture](file:///home/sr/Projects/Workspace/agent-forge/servers/web-observe-capture)

> [!WARNING]
> **Correction:** This is not new work to design — it's an existing, uncommitted, non-functional stub (`git diff servers/web-observe-capture/src/tools/captureTools.ts`) that needs to be replaced before anything is built on top of it. Concretely:
> - `compare_screenshot_baseline` (`captureTools.ts:164`) never reads `baseline_path` and always returns `diff_percentage: 0.0, verdict: 'PASS', match: true`. No image-diff dependency (`pixelmatch`, `pngjs`, `sharp`, etc.) exists in `package.json`. This must become a real perceptual diff against the baseline file, returning actual `diff_percentage`/`verdict`, current/baseline/diff artifact paths, and viewport/browser/platform metadata — per `New-MCP-Servers.md` §2's `compare_screenshot_baseline` requirements.
> - The Actor contract (`captureTools.ts:23-24`) only stores `actor_type`/`actor_id` as passthrough metadata on `open_page_session`. It implements none of: UID-based/`drush uli`/ephemeral-role authentication drivers, environment allowlisting for shared non-production environments, pre-provisioned QA account resolution via secret references, or the `DRIVER_UNAVAILABLE` / `ENVIRONMENT_NOT_ALLOWLISTED` / `ACCOUNT_NOT_CONFIGURED` error taxonomy the roadmap requires.
> - Minor: the existing uncommitted edit also introduced stray blank-line formatting artifacts around the `open_page_session` and `close_page_session` tool entries — clean these up as part of the same change.

- Design and implement real session-opening authentication per the Actor contract in `New-MCP-Servers.md` §2, restricted per environment class (local/disposable vs. approved shared non-production vs. production-prohibited).
- Implement real `compare_screenshot_baseline` with perceptual tolerance, baseline provenance, and diff artifacts.
- Ensure credentials/tokens/cookies/one-time login URLs are never returned or logged, and session metadata records actor type/role/identity provenance.

#### [NEW] [drupal-sandbox](file:///home/sr/Projects/Workspace/agent-forge/servers/drupal-sandbox)
- Create optional controlled-mutation sandbox server providing `create_snapshot`, `create_disposable_clone`, `restore_disposable_clone`, `destroy_disposable_clone`, and `inspect_sandbox_state`, per `New-MCP-Servers.md` §2.

> [!WARNING]
> **Correction (missing onboarding steps):** The draft omits the mechanical steps every other server in this repo went through. Add:
> - `server.manifest.json` with `id: "drupal-sandbox"`, `prohibitions` (reject shared/production targets, no raw SQL return), and `related_servers` — modeled on `servers/drupal-testing/server.manifest.json`.
> - `package.json` named `@drupal-forge/server-sandbox`, `README.md` documenting config/opt-in gating.
> - Registration in `scripts/export-standalone.mjs`'s `pickExternalDeps()` if it needs any non-default external dependency (e.g. a DB driver), and a passing run of `pnpm verify:standalone` once exported.
> - An entry in the root `README.md` server table, npm install line, and unified MCP config JSON block, matching the other 9 servers.
> - A row in `skills/_shared/mcp-lane-preflight.md`'s server table, since that file is the single place lane/server facts are supposed to live (`New-MCP-Servers.md` explicitly says this server is a *separate* safety boundary, not a runtime rung — the preflight doc should say so explicitly rather than leaving it undocumented).

**Decision:** stays in scope for this plan. Ship every mutation tool disabled by default:
- Add `.drupal-sandbox.example.json` (mirroring `servers/drupal-testing/.drupal-testing.example.json`) with a top-level `enabled: false` and per-tool allowlist of environments the clone target may resolve to.
- `create_disposable_clone` / `restore_disposable_clone` / `destroy_disposable_clone` must refuse to run at all unless the project's `.drupal-sandbox.json` explicitly sets `enabled: true` and the resolved target passes the environment allowlist — this is a hard gate, not a warning.
- `inspect_sandbox_state` and `create_snapshot` (read/write to the protected artifact area only, never a live shared/production DB) can remain available without the gate, since they don't mutate a live disposable clone's data.
- Document in `README.md` that turning this server on for a real project is a separate, explicit decision from installing it.

---

### Phase 2: Consolidated Custom Skills

#### [NEW] [dev-testcode](file:///home/sr/Projects/Workspace/agent-forge/skills/dev-testcode/SKILL.md)
- Define TDD workflow: load requirements, inspect capabilities, scaffold test/fixtures, establish `VALID_RED`, implement feature code, reach `GREEN`, execute regression scope and quality checks.
- Depends on Phase 1's `classify_changeset` landing with the correct `ChangesetItem` shape (see correction above) — do not start until that tool is merged and its output has been round-tripped through `select_tests_for_changeset` at least once.

#### [NEW] [dev-validatecode](file:///home/sr/Projects/Workspace/agent-forge/skills/dev-validatecode/SKILL.md)
- Define pre-PR self-check and Code-Level QA orchestrator: Traceability Matrix generation, changeset classification validation, specialist subagent routing, evidence gate evaluation, and report generation (`code-validation-report.md`).

> [!WARNING]
> **Correction (missing dependent work):** Step 7 of this skill (`New-MCP-Servers.md` §3.2, §4 step 9) routes to seven existing specialist skills under a structured contract: input `{ validation_run_id, requirement_ids, changeset_slice }`, output `{ specialist_id, verdict, findings, coverage_notes, artifact_path }`. None of the seven currently support this — they are free-form prose investigative skills. The draft lists zero changes to them.
>
> **Decision:** modify all seven natively rather than wrapping them in `dev-validatecode`, so the contract lives with the source of truth. Add explicit `[MODIFY]` work items for each — every one gets an "Accepted Input" section (`validation_run_id`, `requirement_ids`, `changeset_slice`) and a "Structured Output" section (`specialist_id`, `verdict` in `PASS`/`FAIL`/`BLOCKED`/`DEGRADED`/`NOT_RUN`, `findings`, `coverage_notes`, `artifact_path`) added alongside its existing guardrails/workflow prose, which stays as the skill's actual investigative logic:
> - `skills/config-deploy-gate/SKILL.md` — `specialist_id: config-deploy-gate`
> - `skills/update-hook-safety/SKILL.md` — `specialist_id: update-hook-safety`
> - `skills/render-path-debugger/SKILL.md` — `specialist_id: render-path-debugger`
> - `skills/cacheability-access-auditor/SKILL.md` — `specialist_id: cacheability-access-auditor`
> - `skills/entity-query-analyzer/SKILL.md` — `specialist_id: entity-query-analyzer`
> - `skills/query-performance-investigator/SKILL.md` — `specialist_id: query-performance-investigator`
> - `skills/reference-blast-radius/SKILL.md` — `specialist_id: reference-blast-radius`
>
> Each of these also gets its own `[MODIFY]` line item below, since it's now confirmed in-scope work, not a follow-up.

#### [MODIFY] Specialist skills — add structured contract for `dev-validatecode` routing
Add an "Accepted Input" (`validation_run_id`, `requirement_ids`, `changeset_slice`) and "Structured Output" (`specialist_id`, `verdict`, `findings`, `coverage_notes`, `artifact_path`) section to each. Existing guardrails/workflow prose is untouched — this only adds the calling contract at the top/bottom of each file:
- [config-deploy-gate](file:///home/sr/Projects/Workspace/agent-forge/skills/config-deploy-gate/SKILL.md)
- [update-hook-safety](file:///home/sr/Projects/Workspace/agent-forge/skills/update-hook-safety/SKILL.md)
- [render-path-debugger](file:///home/sr/Projects/Workspace/agent-forge/skills/render-path-debugger/SKILL.md)
- [cacheability-access-auditor](file:///home/sr/Projects/Workspace/agent-forge/skills/cacheability-access-auditor/SKILL.md)
- [entity-query-analyzer](file:///home/sr/Projects/Workspace/agent-forge/skills/entity-query-analyzer/SKILL.md)
- [query-performance-investigator](file:///home/sr/Projects/Workspace/agent-forge/skills/query-performance-investigator/SKILL.md)
- [reference-blast-radius](file:///home/sr/Projects/Workspace/agent-forge/skills/reference-blast-radius/SKILL.md)

#### [MODIFY] [incident-triage](file:///home/sr/Projects/Workspace/agent-forge/skills/incident-triage/SKILL.md)
- Update existing skill to correlate watchdog logs, runtime logs via `inspect_runtime_logs`, `test_run_id` artifacts, route/render evidence, and static reference edges.
- Depends on Phase 1's `inspect_runtime_logs` (`drupal-operations-debug`) landing first — sequence after that item, not in parallel.

#### [NEW] [ticket-handoff](file:///home/sr/Projects/Workspace/agent-forge/skills/ticket-handoff/SKILL.md)
- Define skill for drafting Jira updates from validation artifacts, requiring explicit user approval before sending.

#### [NEW] [dev-shipcode](file:///home/sr/Projects/Workspace/agent-forge/skills/dev-shipcode/SKILL.md)
- Define delivery skill for base branch checks, PR targets, commit conventions, CI run validation, and VCS/PR actions.

---

### Phase 3: Companion Specifications (Templates)

> [!WARNING]
> **Correction:** The draft marks all four items below `[NEW]` at the agent-forge root (and `docs/`) as if they were this repo's own live specs, ready to govern real skill behavior. `New-MCP-Servers.md` explicitly forbids inventing them as such ("its behavior must not be invented") and frames them throughout as **consuming-project policy documents** — i.e., they belong to whatever Drupal project *uses* agent-forge's skills, not to this tooling monorepo. None of the four exist anywhere in this repo today (confirmed by grep — zero hits outside the two planning docs).
>
> **Decision:** build all four as explicitly-labeled templates inside agent-forge, not as asserted-authoritative specs for any real project. Concretely:
> - Location: `docs/templates/` (`spec-start-ticket.md.template`, `spec-model-selection.md.template`, `AGENTS.dist.md.template`, `CICD_AND_CODE_REVIEW.md.template`), not the repo root — the root is reserved for this monorepo's own docs (`README.md`, `New-MCP-Servers.md`, `drupal_tools.md`), and a `.template` suffix plus the `docs/templates/` location makes it visually unambiguous these are starting points, not live specs.
> - Each template's own header must state, in the first paragraph: it is a starting point for a *consuming Drupal project's* policy layer, it is not wired into any agent-forge skill by itself, and the project adopting it is expected to fill in project-specific values (branch names, PR targets, CI provider, escalation thresholds) before treating it as authoritative.
> - `docs/` is already gitignored in this repo (`.gitignore:17`); confirm with the user before `git add -f`-ing anything under `docs/templates/` if these should actually ship as part of the repo (vs. staying local-only) — per standing project convention, files under `docs/` are not committed without explicit confirmation.
> - This still leaves end-to-end skill integration incomplete for any *specific* real project, by design — per the roadmap's own closing note, the server/tool contracts in Phase 1 remain independently complete and testable regardless.

#### [NEW] `docs/templates/spec-start-ticket.md.template`
- Update ticket intake specification for requirement ledger materialization (`specs/<TICKET-ID>.requirements.yml`).

#### [NEW] `docs/templates/spec-model-selection.md.template`
- Incorporate measured inputs from changeset classification and test selection into escalation rules.

#### [NEW] `docs/templates/AGENTS.dist.md.template`
- Document project quality check routing through `drupal-testing` tools with CLI fallback.

#### [NEW] `docs/templates/CICD_AND_CODE_REVIEW.md.template`
- Document screenshot baseline comparison rules, actor provenance, and CI evidence ingestion contracts.

---

## Verification Plan

### Automated Tests
- Run tests and typecheck across monorepo packages:
  `pnpm test`
  `pnpm typecheck`
- Build all server TypeScript projects:
  `pnpm build`

> [!WARNING]
> **Correction (missing steps):** The draft's verification plan omits this repo's standalone-export pipeline, which every modified/new server here goes through (`README.md`'s "Available Tools" and npm-publish story are driven by it). Add:
> - `pnpm export:standalone:all` — regenerate `standalone/*` bundles, including the new `drupal-sandbox` entry and the modified `web-observe-capture`/`drupal-codebase-introspect`/`drupal-operations-debug` bundles.
> - `pnpm verify:standalone` — smoke-test install/build/start for every standalone package (`scripts/verify-standalone.mjs`).
> - Confirm `skills/_shared/mcp-lane-preflight.md`'s server table was updated for any new tool/server (per the roadmap's own rule that lane facts live in exactly one place).
> - Confirm root `README.md`'s server table, npm install command, and unified MCP config JSON were updated for `drupal-sandbox`.

### Manual Verification
- Dry-run validation of `drupal-testing`, `drupal-codebase-introspect`, `drupal-operations-debug`, and `web-observe-capture` tools against local test environments.
- For `compare_screenshot_baseline` specifically: verify against a deliberately *mismatched* baseline image and confirm it returns a real failing verdict — not just against a matching pair. A stub that always passes will pass the "happy path" manual check trivially; the mismatch case is what actually proves the fake-pass problem is fixed.
- Verify skill execution contracts and schema conformance for generated artifacts.
- For `dev-validatecode`: run it end-to-end against a changeset that should trigger at least two specialist skills, and confirm each returns the structured `{ specialist_id, verdict, findings, coverage_notes, artifact_path }` shape rather than a free-form report.
