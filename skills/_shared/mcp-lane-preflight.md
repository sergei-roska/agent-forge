# MCP Lane Preflight (shared)

Load this reference before any reporter or auditor step that touches runtime, config,
content, render, ops, or HTTP.

Do not restate this file's lane facts or envelope mechanics inside a skill - a corrected
fact here must not need five edits elsewhere. A skill states only what this file cannot
know: when to run the HTTP probe, which blind spots matter for its question, which of *its
own* tools actually paginate, and what a partial answer means for its verdict.

This is a procedure against the MCP servers in `servers/`, not a Drupal documentation
rewrite and not the older planned alias map (`drupal-static`, `drupal-ops`, `drupal-db-ops`,
etc.).

## Actual servers

| Server id | Role | Needs |
| --- | --- | --- |
| `drupal-codebase-introspect` | Static code inventory and finders | Files on disk |
| `local-memory-search` | Hybrid / keyword / graph search over the local index | Existing index |
| `drupal-operations-debug` | `debug_*` health, watchdog, queues, cron, cache, updates | Drush bootstrap |
| `drupal-operations-debug` | `inspect_runtime_logs` (CLI PHP / PHP-FPM / webserver / container stderr) | **No bootstrap** — Lando/DDEV/Docker/local log access; unreadable sources return `LOG_SOURCE_UNAVAILABLE` |
| `drupal-config-intelligence` | Config inspect, drift, deps, impact, split/recipe | Drush for active; sync YAML without |
| `drupal-content-model` | Editorial model, field usage, references, displays | Drush bootstrap |
| `drupal-runtime-inspect` | Entity types, bundles, fields, modules, themes, routes, services, plugins | Drush bootstrap |
| `drupal-render-theming` | Theme state, templates, preprocess, SDC, render arrays | Drush bootstrap |
| `web-observe-capture` | Browser sessions, screenshots, DOM/layout | Playwright + reachable URL |
| `drupal-testing` | Test capability inspection, discovery, execution, quality checks, scaffolding, artifacts | Filesystem for discovery; explicit allowlisted prerequisites for execution |
| `drupal-sandbox` | **Optional** controlled-mutation boundary: opaque snapshots + disposable-clone create/restore/destroy | **Not a runtime rung.** Disabled by default; mutation tools hard-gated on `enabled:true` + allowlisted local/disposable target |
| `local-memory-indexer` | Index build/resume (write path) | Explicit user approval |

Test capabilities are orthogonal to these runtime lanes. Use `drupal-testing:inspect_test_environment`; never infer Unit, Kernel, Functional, FunctionalJavascript, or JavaScript availability from a successful Drupal bootstrap.

There is **no** `drupal-db-ops` server. Do not call it or invent PDO-only mirrors of config
or ops tools. Prefer the Drush-backed servers when bootstrap works; when it does not,
stay on disk/static evidence and declare the gap.

Short names in older notes (`drupal-config`, `drupal-render`, `drupal-ops`, …) map to the
ids above — always use the real server id when naming a tool's owner.

## Envelope reading (drupal-* and mcp-core)

Drupal MCP tools return the shared envelope:

`{ summary, data[], pagination?, warnings?, source_of_truth? }`

1. Prefer `summary`, `warnings[]`, and item-level fields (`error`, `warning`,
   `drift_count: null`, `method: filesystem_fallback`) over inventing an `ok`/`errors`
   shape — that shape is not what these servers emit.
2. `source_of_truth: config_sync` (or dependency `method: filesystem_fallback`) means
   sync/export-only evidence. Never treat it as a clean active-vs-sync read.
3. Paginate only when the tool **handler** applies `offset` / `limit` / `cursor` and the
   response includes usable `pagination.has_more` / `next_cursor`. Spreading
   `SharedArgsSchema` into the input schema does **not** by itself mean the tool pages.
4. Do not pass `limit` on a call whose count you will treat as complete unless the tool
   documents and implements pagination.
5. MCP transport failures use `isError` (especially browser and non-Drupal servers). Branch
   on that for `web-observe-capture` and `mysql` if present.

### Servers outside the Drupal envelope

- **`web-observe-capture`**: `open_page_session`, DOM/layout, screenshots, `close_page_session`.
  Always close sessions you open. `url` in the open response is the requested URL; confirm
  landing with `title` (and an independent HTTP probe when status matters).
- **`mysql`** (if connected): success is a bare JSON array/object; failure is `isError`.
  Not part of this preflight. Use only when a skill needs raw SQL and the user allows it.
- **`local-memory-search`**: see below; never start/rebuild the index unless the user
  explicitly approves (that is `local-memory-indexer`).

## Probes

Run once per skill invocation. Reuse the resolved lane. If probes cannot establish
bootstrap or HTTP when required, report `unresolved` with the failure text.

| # | Probe | Success | Failure |
| --- | --- | --- | --- |
| 1 | `drupal-operations-debug` `debug_environment_summary` | Drupal bootstraps → runtime lane available | Record the error text; keep runtime/config-active tools unresolved. Continue any independent HTTP or disk work the skill needs. |
| 2 | Bash `curl -sS -k -o /dev/null -w '%{http_code}' --max-time 20 https://<site>/` | 2xx/3xx → site serves | See status reading below |

### Probe 2 status reading

- **2xx / 3xx** → the site serves. Do not require 200; a front-page 302 is normal.
- **502 / 503 / connection refused / timeout** → appserver or proxy is not answering.
  Probe 1 cannot see this.
- **500** → stack is up; the request failed inside the application.

### When to run which probe

- Skip the whole preflight for pure on-disk scans (`drupal-codebase-introspect` /
  filesystem only).
- Run probe 1 whenever the skill needs bootstrapped Drupal evidence (ops, active config,
  content model, runtime inspect, render).
- Run probe 2 whenever the question is user-visible serving ("site down", "500 on /foo",
  render/markup diagnosis). A successful Drush call does not prove the site serves.

## One signal, one question

| Question | Evidence |
| --- | --- |
| Does the site serve? | Bash `curl` status |
| What does the booted application say? | `drupal-operations-debug` / other Drush-lane servers |
| What does sync config on disk say? | `drupal-config-intelligence` with sync/filesystem paths |
| What does the page look like? | `web-observe-capture` (after the HTTP probe proves serving) |

Do not infer "site down" from a failed Drush call, or "site up" from a successful one.

## local-memory-search

Before any hybrid/semantic/keyword/similar use of this server, call `index_status`. If
embeddings are incomplete, continue with keyword/FTS only where the tool supports it and
state that coverage limitation. `search_similar` requires a seed `file_path` with a stored
vector — it does not degrade to keyword. Do not start or rebuild the index unless the user
explicitly approves (`local-memory-indexer`).
