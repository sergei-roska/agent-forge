# CI/CD & Code Review (Project Template)

> **Adopting project must fill in:** CI provider and workflow names, mandatory-check list,
> baseline image storage location, approved actors per environment, and review sign-off
> rules.

This policy makes visual/browser evidence and CI ingestion explicit, replacing any implied
"just compare screenshots" behavior.

## Screenshot baseline comparison

- A screenshot **without** comparison is manual-review evidence only. It can never
  independently produce an automated `PASS`.
- Automated visual verdicts come from `web-observe-capture:compare_screenshot_baseline`,
  which returns a real perceptual `diff_percentage`, a `PASS`/`FAIL`/`BLOCKED` verdict, and
  current/baseline/diff artifact paths.
- A **missing baseline is `BLOCKED`**, never a silent `PASS`. A **dimension mismatch is
  `FAIL`**.
- Comparisons must match viewport and actor. Record browser/platform metadata and the
  perceptual tolerance used.
- Baseline provenance (who/what produced the baseline, when, at which viewport/actor) is
  stored at `<fill in baseline location>` and reviewed on change.

## Actor provenance

- Every browser session records actor type and identity provenance: `anonymous`,
  `ephemeral_account`, or `preprovisioned_account`.
- Production authenticated sessions are prohibited. On approved shared non-production
  environments, only pre-provisioned QA accounts (resolved via secret references, never raw
  credentials) are permitted.
- When a required actor is unavailable, the record distinguishes `DRIVER_UNAVAILABLE`,
  `ENVIRONMENT_NOT_ALLOWLISTED`, and `ACCOUNT_NOT_CONFIGURED`. Any of these blocks the
  affected requirement.

## CI evidence ingestion

- CI is an independent evidence source layered on top of local validation.
- Mandatory CI checks (`<fill in list>`) must pass. A missing mandatory CI run is `BLOCKED`.
- Ingested CI evidence records status, workflow URL, commit SHA, and failed jobs, and is
  attached to the delivery/validation verdict.

## Verdict semantics

- Aggregate precedence is `FAIL` > `BLOCKED` > `PASS`. Non-executable or partial checks are
  never promoted to `PASS`.

<!-- Fill in CI provider details, mandatory checks, baseline storage, and review rules. -->
