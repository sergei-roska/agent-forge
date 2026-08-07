# `/start-ticket` — Ticket Intake & Requirement Ledger (Project Template)

> **Adopting project must fill in:** tracker/issue-ID format, spec vs plan defaults,
> requirement-ID scheme prefix, and where `specs/` lives in the repo.

`/start-ticket` is the single point where requirement IDs are minted and persisted. Later
skills (`dev-testcode`, `dev-validatecode`, `ticket-handoff`) consume this ledger and must
never renumber or re-mint IDs.

## Outputs

- `specs/<TICKET-ID>.md` — human-readable implementation spec.
- `specs/<TICKET-ID>.requirements.yml` — the machine-readable requirement ledger.

## Modes

- **`spec` mode:** write both the implementation spec and the requirement ledger.
- **`plan` mode:** either persist the approved ledger before execution, or add an explicit
  materialization step. Resolve any "no file is created" default in the project's own copy —
  do not leave it ambiguous.

## Requirement ledger (`specs/<TICKET-ID>.requirements.yml`)

Each requirement records:

- `id` — stable ticket-scoped form, e.g. `PSP-123-AC-01`. IDs are minted once; later changes
  bump a `revision` or retire an ID, never silently reuse it.
- `revision` — integer; a bump makes the requirement `NOT_RUN` for gate purposes until
  re-evidenced.
- `source` — one of `ticket body`, a structural field, a comment ID, a linked issue, an
  attachment, a user clarification, or `agent-inferred`, plus fetch provenance.
- `actor` — the actor the requirement is expressed for (e.g. `anonymous`, `authenticated
  editor`), where relevant.
- `status` — `mandatory` or `advisory`. `agent-inferred` requirements are proposals and
  cannot become `mandatory` without recorded human confirmation.
- `expected_behavior` — the observable behavior, phrased so a test can assert it.
- `do_not_touch_scope` — paths/surfaces this ticket must not modify.

## Rules

- IDs, provenance, actor expectations, mandatory/advisory status, revision, and
  do-not-touch scope are all required fields — an incomplete ledger blocks downstream gates.
- The ledger stores definitions only. Run-specific verdicts live in append-only validation
  artifacts under `qa/runs/<validation-run-id>/`; new evidence never overwrites history.
- A retired ID is never re-minted.

<!-- Fill in project-specific intake steps, tracker integration, and approval rules here. -->
