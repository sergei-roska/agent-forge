---
name: dev-shipcode
description: Close the delivery loop for a validated Drupal change against project policy — validate base branch, required PR targets, changed-scope boundaries, commit/PR description contents, and project reminders (e.g. dual PRs), then add CI as an independent evidence source. VCS pushes, PR creation, comments, transitions, merges, and reruns are explicit external actions requiring approval. Use after dev-validatecode passes and the human wants to ship.
---

# Ship Code (Project-Policy Delivery Layer)

Deliver a validated change according to the consuming project's policy. Branch, PR,
tracker, and CI rules vary by project, so this skill reads project policy (for example an
`AGENTS.dist.md`-derived `AGENTS.md`) rather than assuming conventions, and it treats CI as
an independent gate on top of local validation.

## Guardrails

- **All VCS/PR actions are explicit external actions and are never implied by local
  validation.** Pushes, branch creation, PR creation, comments, transitions, merges, and CI
  reruns require explicit user approval — present exactly what will run and wait.
- Confirm the issue ID and branch name before creating a branch, committing, or pushing.
  Branch names follow `<category>/<issue-id>` where `<category>` ∈
  `{feature, bugfix, hotfix, test}`. If category or issue ID is unconfirmed, stop and ask.
- A local `PASS` cannot override a failing or missing mandatory CI run. After a branch/PR
  exists, record CI status, workflow URL, commit SHA, and failed jobs in the delivery
  verdict; a missing mandatory CI run is `BLOCKED`, not `PASS`.
- Read project policy for the real base branch, required PR target(s), changed-scope
  boundaries, commit/PR description requirements, and reminders like dual PRs. Do not invent
  policy. If the policy document is absent, say so and do not fabricate its rules.
- Do not amend published history, force-push, skip hooks, or update git config. Do not merge
  unless explicitly approved.
- Never include secrets, credentials, tokens, or raw log/SQL contents in commit messages,
  PR bodies, or comments.
- This skill does not re-run requirement validation (that is `dev-validatecode`) or draft
  tracker updates (that is `ticket-handoff`); it consumes their artifacts.

## Workflow

1. **Preconditions.** Confirm a passing/known `dev-validatecode` aggregate verdict exists
   for this change. If the gate is `FAIL`/`BLOCKED`, surface it and do not proceed to ship
   without explicit override acknowledgement.
2. **Read policy.** Load the project-policy document. Extract base branch, required PR
   target(s), scope boundaries, commit/PR description contents, and special reminders (dual
   PRs, changelog, etc.).
3. **Validate locally.** Confirm the current branch name matches `<category>/<issue-id>` and
   the intended base; confirm the changed scope is within policy boundaries; draft the
   commit message and PR body per policy.
4. **Propose actions.** Present the exact ordered external actions (branch, commit, push, PR
   create against target, any dual-PR steps), each marked `requires approval`. **Wait.**
5. **Execute approved actions only.** After push/PR exists, capture CI as independent
   evidence: status, workflow URL, commit SHA, failed jobs. A mandatory CI failure or
   absence blocks the delivery verdict.
6. **Deliver verdict.** Combine local validation + CI evidence into a delivery verdict and
   report the PR URL and CI status.

## Report

Return: policy checks (base branch, PR target, scope, description) with pass/fail;
the ordered list of proposed external actions each marked `requires approval`; after
approved execution, the branch/PR URL(s) and CI evidence (status, workflow URL, SHA, failed
jobs); and the combined delivery verdict. List every action that was declined or skipped.

Never push, open, or merge a PR without explicit approval, and never let a local `PASS`
stand in for a failing or missing mandatory CI run.
