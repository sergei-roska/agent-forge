---
name: deprecation-assistant
description: >-
  Активируется при: Drupal upgrade readiness, deprecation scan, deprecated API/symbol
  replacement, hook modernization, Twig/JS/library/composer deprecations in custom code.
  Предназначен для find/assess/remediate/verify deprecated Drupal APIs in custom
  modules/themes/profiles. НЕ активировать для: EntityQuery performance patterns
  (→ entity-query-analyzer), cache metadata access bugs (→ cacheability-access-auditor),
  Migrate API imports (→ drupal-migration), or pending hook_update_N safety
  (→ update-hook-safety).
---

# Drupal Deprecation Assistant

Find and remove deprecations without claiming more coverage than the available evidence supports.

Load [`../_shared/mcp-lane-preflight.md`](../_shared/mcp-lane-preflight.md) before any
runtime-dependent step (section 6). Section 2 is filesystem-only and skips preflight.

## Guardrails

- Default to report-only. Do not modify source or configuration unless the user explicitly asks for remediation.
- Limit scope to custom modules, custom themes, and custom profiles. Contributed and core code are outside this skill's scan scope.
- Establish the installed Drupal/PHP versions, target compatibility range, and real project commands before classifying findings. Read local Composer constraints and tool configuration; do not infer the target or available tooling.
- Treat PHP, Twig, extension metadata, Composer manifests, configuration YAML, library declarations, JavaScript, and runtime deprecations as separate analysis surfaces. No clean result on one surface closes another.
- Never treat PHP static analysis as coverage for Twig, *.info.yml, composer.json, deprecated configuration keys, *.libraries.yml, or JavaScript. This remains true even when the PHP analyzer and deprecation rules are correctly configured.
- Discover which analyzers are installed and configured for each surface. Examples to investigate, not mandatory dependencies, include a broad Drupal compatibility analyzer such as Upgrade Status, PHPStan deprecation extensions for PHP, configured ESLint rules/plugins for JavaScript, and runtime deprecation collection in functional or WebDriver tests.
- Verify each discovered tool's documented and configured coverage. Do not infer coverage from a package name, installation, or clean exit code.
- When a surface has no effective analyzer, record the gap and recommend suitable tooling in the report.
- Never install or configure analyzer or fixer tooling without explicit user approval.
- Do not start or rebuild the local-memory index without explicit user approval. An incomplete embedding index is a coverage limitation, not permission to mutate it.
- There is no `drupal-db-ops` or `drupal-ops` server. Static finders live on
  `drupal-codebase-introspect`; bootstrapped registry and config tools use
  `drupal-runtime-inspect`, `drupal-config-intelligence`, and `drupal-operations-debug`
  when probe 1 succeeds.
- Never raise core_version_requirement, PHP constraints, or dependency constraints merely to silence a finding. Change constraints only when the task includes that compatibility decision and the code satisfies the full declared range.
- Before manually remediating a repeated deprecation family, discover whether the project has an automated fixer for it, such as a Rector-based codemod. If present, dry-run it and review the proposed diff first. If absent, report that fact and proceed manually only when authorized.
- Keep each remediation behavior-preserving and reviewable. Do not combine deprecation fixes with unrelated modernization or style cleanup.

## Workflow

### 1. Fix the contract and coverage model

1. Confirm whether the request is report-only, remediation, or both. Treat an unspecified request as report-only.
2. Record included custom-code roots and explicit exclusions.
3. Determine the installed and target Drupal/PHP compatibility range from the task and project files.
4. Discover the project's configured analysis and fixer commands and how they run inside Lando.
5. Build a coverage matrix before scanning:

| Surface | Installed tool and command | Requires Drupal bootstrap | Effective coverage | Status |
| --- | --- | --- | --- | --- |
| PHP | discovered from project | yes/no | verified from config/docs | covered/gap |
| Twig | discovered from project | yes/no | verified from config/docs | covered/gap |
| Extension metadata (*.info.yml) | discovered from project | yes/no | verified from config/docs | covered/gap |
| Composer manifests | discovered from project | yes/no | verified from config/docs | covered/gap |
| Configuration YAML | discovered from project | yes/no | verified from config/docs | covered/gap |
| Library declarations (*.libraries.yml) | discovered from project | yes/no | verified from config/docs | covered/gap |
| JavaScript | discovered from project | yes/no | verified from config/docs | covered/gap |
| Runtime deprecations | discovered from project | yes/no | verified from config/docs | covered/gap |

6. For every uncovered surface, identify one or more suitable candidate tools and recommend installation/configuration in the final report. Keep candidates advisory, not mandatory.

### 2. Bound the filesystem surface

This inventory phase is filesystem-only and skips runtime lane preflight.

1. Call `drupal-codebase-introspect` `list_custom_modules` and `summarize_code_inventory` to establish the custom-module blast radius. Enumerate custom theme and profile roots from the verified project structure as well; do not assume the module list covers them.
2. Use relevant registry finders: find_hook_implementations, find_service_definitions, find_event_subscribers, find_preprocess_functions, and find_plugin_classes.
3. Do not pass limit when a result count or complete set matters.
4. Classify finder results yourself. Suffix matching can include unrelated hooks and *.api.php stubs, and returned module attribution can be wrong. Scope by verified path and implementation name, never by the reported module field alone.
5. Treat find_plugin_classes as recall, not classification. Read each relevant implementation to determine annotation-based versus attribute-based discovery. Do not trust plugin_type or module fields without checking the source file; malformed attribution is possible.
6. Do not assume annotation-based plugin discovery is deprecated for every plugin type. Verify separately whether the plugin manager/type and the individual implementation require a change across the target range.
7. Do not use find_hook_implementations to enumerate numbered update hooks. If upgrade scope includes them, inspect *.install and *.post_update.php files directly.

Registry finders do not replace scanning method bodies, Twig expressions, YAML values, JavaScript, constants, service IDs, or Composer constraints.

### 3. Discover findings

1. Run every installed filesystem-capable analyzer from the coverage matrix before exact symbol searches. Preserve raw locations, rule identifiers, surface, and command.
2. Defer any analyzer that requires Drupal bootstrap to section 6. Do not mark its surface covered yet.
3. After the initial analyzer pass completes, even when it reports no findings, call local-memory-search index_status.
4. Use search_keyword for exact deprecated symbols and replacement candidates from analyzer output or current authoritative documentation. If embeddings are complete, use search_hybrid to broaden discovery. If incomplete, label the search keyword-only and do not report "no usages" from semantic absence.
5. Read every match in context. Separate executable usage from comments, documentation, fixtures, compatibility shims, and patches.
6. Verify proposed deprecation status and replacement against current official Drupal change records/API documentation or the project's approved documentation source.

Build a finding ledger with: surface, deprecated element, evidence source, file and line, applicable target range, verified replacement source, confidence, and remediation status.

### 4. Map impact before editing

For every confirmed finding selected for remediation:

1. Call local-memory-search find_callers for PHP symbols.
2. Supplement call-graph results with exact search when usage can be dynamic, configured through a service/plugin ID, declared in YAML/Twig/JavaScript, or registered by Drupal discovery.
3. Identify service definitions, constructor and factory call sites, tests, subclasses, decorators, plugin definitions, hook bridges, and container wiring affected by the change.
4. State the expected file-level blast radius. If a replacement changes public behavior or the supported compatibility range, stop for user approval.

Do not edit until callers and non-PHP registrations have been checked.

### 5. Classify risky remediation families

Before changing static service access:

1. Determine whether the finding is a deprecated API, method, or service ID that requires replacement.
2. Distinguish that from permitted service lookup in procedural/global code.
3. Distinguish both from a best-practice dependency-injection refactor in a container-created class.
4. Treat only the first case as automatic deprecation remediation. Use dependency injection only when the verified replacement requires it or the user explicitly included that refactor.

Before converting a procedural hook to an attribute-based class, confirm through current documentation:

1. Whether this specific category - module hook, theme hook, or install/update hook - is eligible across the complete target range.
2. Whether a backward-compatibility bridge is required for the lower end of that range and what removing the procedural implementation would break.
3. That the procedural and attribute implementations cannot execute twice when both exist.

### 6. Complete runtime-dependent discovery

Run this section when either applies: the coverage matrix contains an installed analyzer that requires a bootstrapped Drupal runtime, or the finding ledger contains a hook, service, plugin, or other registry-shaped finding selected for remediation. These are independent triggers - a project can need registration verification later even when no installed analyzer requires bootstrap. Skip the section only when neither applies, and record that bootstrap was not established.

1. Run preflight probe 1 from the shared reference: `drupal-operations-debug` `debug_environment_summary`.
   - On failure: record the error text; leave any runtime-dependent analyzer surface uncovered; mark bootstrap unavailable. Read `summary`, `warnings[]`, and item-level fields — do not branch on invented error-code constants such as `DB_CONNECTION_FAILED` or `DRUPAL_BOOTSTRAP_FAILED`.
   - On success: record bootstrap available. If the coverage matrix has a runtime-dependent analyzer, run it now, restricted to the custom-code scope when supported.
2. When registration must be verified at bootstrap, use `drupal-runtime-inspect` (`inspect_modules`, `inspect_services`, `inspect_plugins`, etc.) and `drupal-config-intelligence` for active config. Do not call `drupal-db-ops`, `drupal-ops`, or `drupal-static`.
3. Add any analyzer results to the finding ledger and return to section 4 for every newly confirmed finding.

For a report-only request, stop after the ledger and report are complete.

### 7. Remediate in narrow batches

Proceed only with explicit remediation authorization.

1. Group one related deprecation family into a reviewable batch.
2. Discover installed automated fixer tooling for that family.
   - If present, run its dry-run mode first, inspect the proposed diff, and apply only the relevant changes.
   - If absent, recommend suitable tooling and perform the authorized remediation manually.
3. Apply the replacement verified for the complete target range.
4. When dependency injection is required, update the object-specific constructor/factory wiring, service YAML, subclasses, mocks, and tests as one batch. Do not assume one injection pattern works for every Drupal-created object.
5. Apply the hook conversion checks from section 5 and preserve any required bridge.
6. Preserve compatibility shims when the declared range requires them. Make the boundary explicit and verifiable; do not add speculative shims.
7. Re-read complete changed files and inspect the diff before verification.

### 8. Verify each batch

Run only commands supported by the project, always through Lando.

1. Run syntax checks for changed PHP files.
2. Re-run every relevant analyzer from the coverage matrix on the narrowest meaningful scope, then its normal full custom-code scope when practical.
3. For runtime-dependent analyzers, reuse the bootstrap lane from section 6. Do not silently skip them after remediation.
4. Run relevant tests and code-style gates when they are established project checks.
5. Repeat exact symbol searches and relevant `drupal-codebase-introspect` finders. Confirm old usages are gone from the intended scope and hooks, services, subscribers, preprocess functions, or plugins remain discoverable.
6. If runtime registration changed, confirm bootstrap was established: reuse it from section 6, or, if section 6 was skipped, run preflight probe 1 now before verifying. When bootstrap is available, use the relevant `drupal-runtime-inspect` or `drupal-config-intelligence` tool to verify registration. When bootstrap is unavailable, report that registration remains unverified.
7. Inspect the final diff for unrelated edits and compatibility constraints changed without an explicit decision.

A batch passes only when configured analyzers no longer report the finding on their actual surfaces, affected callers are covered, registrations still resolve where verifiable, and relevant tests pass. If any promised surface lacks an effective analyzer, label the result "remediated against identified findings", not "deprecation-free".

## Report

Write the report to a user-specified Markdown .md file. If no path was supplied, ask for one before creating the report. In report-only mode, do not modify source or configuration files.

Include:

- custom-code scope and installed/target compatibility range
- coverage matrix with tools, commands, bootstrap requirements, and uncovered surfaces
- index mode: semantic or keyword-only
- findings grouped as confirmed, false positive, compatibility-dependent, and unresolved
- caller/blast-radius summary for remediated symbols
- changed files, only when remediation was explicitly authorized
- verification commands and results
- bootstrap lane status when a runtime-dependent analyzer or registration check was needed
- recommended analyzer/fixer tooling for every uncovered surface, clearly marked as not installed
- residual coverage gaps and decisions still required

Never collapse a clean PHP scan, incomplete index, unavailable analyzer, or unavailable bootstrap into a clean bill of health.
