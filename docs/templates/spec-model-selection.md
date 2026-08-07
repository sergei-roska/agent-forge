# Model Selection & Escalation (Project Template)

> **Adopting project must fill in:** the concrete model tiers, the numeric thresholds for
> each escalation trigger, and any per-subsystem overrides.

This policy turns *measured* signals from the deterministic changeset/test tooling into
model-escalation decisions. It must use measured inputs, not intuition.

## Measured inputs

These come from real tool output, not guesses:

- From `drupal-codebase-introspect:classify_changeset`: number of changed files, the set of
  Drupal surface classes touched, cross-subsystem span, and rename/delete/untracked counts.
- From `drupal-testing:select_tests_for_changeset`: number of selected tests, module-level
  fallback suites, estimated cost/confidence, and — critically — the count of **affected
  surfaces with no known test**.
- From `trace_code_references`: blast-radius edge count and any unsupported dynamic
  references.

## Escalation triggers (set thresholds per project)

- **Cross-subsystem change:** surfaces span ≥ `<N>` distinct subsystems → escalate.
- **Blast radius:** reference edges ≥ `<N>` or unsupported dynamic references present →
  escalate.
- **Missing-test coverage:** affected-surface-with-no-test count ≥ `<N>` → escalate (a
  missing test for an affected surface is explicit coverage evidence, not a pass).
- **Long session:** elapsed turns/budget ≥ `<N>` → escalate to preserve reasoning quality.

## Rules

- Escalation triggers are evaluated on measured counts only; a trigger fired on an
  unmeasured guess is invalid.
- Escalation raises capability; it never lowers the evidence bar. A more capable model still
  cannot promote `NOT_RUN`/`BLOCKED`/`DEGRADED` to `PASS`.

<!-- Fill in the project's model tiers and exact thresholds here. -->
