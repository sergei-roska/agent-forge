---
name: ticket-handoff
description: Draft a concise tracker (e.g. Jira) update from a completed validation artifact — requirement verdicts at their current revision, blockers, the validation_run_id, artifact/PR links, and residual human decisions. Drafting is local and safe; posting comments, transitions, assignments, or links are external writes that require explicit user approval. Use after dev-validatecode produces a report and the human wants to communicate status to the tracker.
---

# Ticket Handoff (Project-Policy Layer)

Turn a finished validation artifact into a clear, honest tracker update. This skill is a
project-policy delivery step: trackers, fields, and transition workflows vary per project,
so it drafts against a completed artifact rather than re-deriving verdicts.

## Guardrails

- **Draft-only by default. Every external write requires explicit user approval.** Jira (or
  other tracker) comments, status transitions, assignments, and link creation are external
  writes — present the exact draft and target, and wait for confirmation before sending.
- Report verdicts exactly as recorded in the validation artifact, keyed by
  `(requirement_id, revision)`. Do not re-run analysis, upgrade a `BLOCKED`/`DEGRADED`
  verdict, or infer a `PASS` the artifact does not contain.
- Never invent a `validation_run_id`, `test_run_id`, artifact path, or PR link. If one is
  missing from the artifact, say so and leave it out.
- Do not paste secrets, credentials, tokens, one-time login URLs, or raw log/SQL contents
  into a tracker draft. Reference artifacts by path/ID.
- Confirm the issue ID before drafting anything scoped to a ticket. If the ID is ambiguous
  or unconfirmed, stop and ask.
- This skill does not decide branch/PR mechanics or push code — that is `dev-shipcode`.

## Workflow

1. Read the final validation artifact for the run (`code-validation-report.md` /
   `qa/runs/<validation-run-id>/`). Confirm the ticket ID it belongs to.
2. Extract, without re-deriving: the aggregate verdict, per-requirement verdicts at their
   current revision, open blockers, residual human decisions, the `validation_run_id`, and
   any artifact/PR links present.
3. Compose a concise tracker update:
   - One-line aggregate status (with the `FAIL` > `BLOCKED` > `PASS` outcome)
   - Requirement verdict table or bullets (ID, revision, verdict, gap if not `PASS`)
   - Blockers and what would unblock each
   - `validation_run_id` and artifact/PR links
   - Explicit residual human decisions
4. Present the draft plus the exact target (tracker, issue ID, and whether it is a comment,
   transition, assignment, or link). **Wait for explicit approval.**
5. On approval, perform only the approved write(s). Report back what was posted and the
   resulting URL/ID. On no/partial approval, leave the tracker untouched.

## Report

Return the drafted update and a short list of proposed external actions, each marked
`requires approval`. After an approved send, report the concrete result (URL/ID) and any
actions that were declined or skipped.

Never post to a tracker without explicit approval, and never present a verdict the
validation artifact does not actually record.
