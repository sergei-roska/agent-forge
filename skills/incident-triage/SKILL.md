---
name: incident-triage
description: >-
  Активируется при: site down, WSOD, 500/502/503, "сайт лежит/тормозит/странно себя ведёт",
  watchdog flood, cron stuck, queue backlog, post-deploy breakage, unexplained errors,
  incident / outage / triage / root-cause hypotheses. Предназначен для ranked hypotheses
  with evidence only (report-only). Preconditions: run mcp-lane-preflight bootstrap+HTTP.
  НЕ активировать для: config import gate (→ config-deploy-gate), wrong template markup
  (→ render-path-debugger), query EXPLAIN plans (→ query-performance-investigator),
  implementing fixes, cache clears, or remediation.
---

# Drupal Incident Triage

Given "the site is broken / slow / behaving oddly", produce ranked hypotheses with
evidence. Do not remediate during triage.

Load [`../_shared/mcp-lane-preflight.md`](../_shared/mcp-lane-preflight.md) first. This
skill always runs the bootstrap probe and the HTTP probe. Report lane status (bootstrap
available / unavailable, HTTP status class), or `unresolved` with failure text, as the
first line of output.

## Guardrails

- Remain report-only. Do not restart services, clear or warm caches, revert config, run
  updates, enable modules, or "fix" the site as part of triage. Clearing caches destroys
  evidence.
- This skill's characteristic failure is a fabricated incident. Apply the shared
  reference's "one signal, one question" mapping strictly: no single failed call becomes a
  hypothesis, and a disagreement between two lanes is only a finding once you have checked
  that both were answering the same question about the same machine.
- Watchdog is "what was happening before the site died", not proof of the fatal that
  killed bootstrap. Bootstrap fatals usually land in the PHP error log, not dblog.
- Both `debug_watchdog` `severity` and `debug_failed_operations` `severity_threshold` are
  **exact equality**, not ranges. Loop `0`, `1`, `2`, `3` as separate calls when you need
  emergency-through-error coverage. The ops README documents this limitation explicitly.
- When watchdog returns an item-level `error` (e.g. table missing / dblog unavailable),
  redirect to the configured log channel. Do not report "no errors". There is no
  `WATCHDOG_TABLE_MISSING` error code constant — read the returned `error` / `details`
  text.
- Prefer MCP tools; use Bash only for the HTTP probe, PHP error log reads, and other gaps
  the servers do not cover. Anything that must run *inside* the site goes through `lando`
  — host-side it silently reads the wrong environment. The HTTP probe is the deliberate
  exception: its purpose is to hit the proxy from outside as a client would.
- There is no `drupal-db-ops` server. All `debug_*` tools live on
  `drupal-operations-debug` and require Drush bootstrap. When bootstrap fails, skip them
  and rely on HTTP, `drupal-operations-debug` `inspect_runtime_logs` (non-bootstrap CLI
  PHP / PHP-FPM / webserver / container logs), `drupal-codebase-introspect`, and
  `local-memory-search`.
- `inspect_runtime_logs` returns `LOG_SOURCE_UNAVAILABLE` per source when it cannot read a
  log — treat that as a coverage gap, never as "no errors". It is the MCP path for the same
  container/PHP logs you would otherwise read by hand.
- Call `local-memory-search` `index_status` before search. Incomplete embeddings mean
  keyword-only coverage — say so.
- Establish installed Drupal major only as report context. Verify version-sensitive
  remediation ideas against current docs later; this skill does not prescribe fixes.

## Workflow

### 1. Preflight (mandatory)

1. Run probes from the shared reference: `drupal-operations-debug`
   `debug_environment_summary`, then Bash `curl` HTTP status.
2. Emit first report line: bootstrap + HTTP status class, or `Lane: unresolved` with
   failure text when observations do not establish either.
3. If bootstrap fails, record the error text but still finish the HTTP probe. Mark
   `debug_*` unavailable; do not call the environment down unless HTTP or appserver logs
   support that conclusion.
4. If HTTP shows 502/503/timeout while bootstrap succeeded: lead with appserver/proxy
   down. Drush success does not refute that.
5. If HTTP shows 500: stack serves; application error path is in play.
6. Without bootstrap, state blind spots: no watchdog via MCP, no route/service/plugin
   registry, no queue/cron/cache/update tools. Runtime logs are still reachable — call
   `drupal-operations-debug` `inspect_runtime_logs` (sources `php_cli`, `php_fpm`,
   `webserver`, `container`) for the fatal that killed bootstrap, and treat each
   `LOG_SOURCE_UNAVAILABLE` as a named coverage gap.

### 2. Signals

Use `drupal-operations-debug` only when bootstrap succeeded:

1. `debug_runtime_health` first — aggregate cron/updates/maintenance check. Optional
   `include_domains` / `include_recommendations`. Its OK/WARNING-style summary is
   orientation, not a root cause.
2. `debug_failed_operations` for the cross-domain failure scan. Pass `since` when known.
   `severity_threshold` is exact match (default `3`) — loop `0`–`3` for broader coverage.
3. `debug_watchdog` for the incident time window (`since` / `until`, optional `type`,
   `query`, `limit` default 50 max 1000). Severity is exact equality as a string
   (`"0"`…`"3"`). No pagination cursor: when a result hits `limit`, split the time window
   or narrow type/query and report remaining bounded coverage.
4. Remember `query` matches the stored message template via SQL `LIKE`, not necessarily
   the fully rendered message returned in `message`. Say so when reporting "no matches".
5. Before concluding from watchdog alone, read the PHP error log. Prefer
   `drupal-operations-debug` `inspect_runtime_logs` (`sources: ["php_cli","php_fpm",
   "webserver","container"]`, with `query` / `severity` filters) — it reads the same logs
   without bootstrap and returns `LOG_SOURCE_UNAVAILABLE` per source you must report as a
   gap. Fall back to Bash only for what it cannot reach: check `.lando/php.ini` for an
   `error_log` directive first; absent one, PHP fatals go to the appserver container's log
   rather than any host path, so read them with `lando logs -s appserver` (add `--follow`
   only for a live reproduction). If a path is configured, it is a path *inside* the
   container — reach it through `lando`, never by reading the host filesystem. Treat missing
   log access as a coverage gap, not as "no fatal".

### 3. Subsystems

Still read-only. Distinguish stuck infrastructure from application bugs:

1. `debug_queue_state` (optional `queue_name`, `include_claimed`)
2. `debug_cron_state`
3. `debug_cache_state` (bin health only — not proof of a root cause by itself;
   `include_size_estimate` for counts)
4. `debug_update_state` (`include_pending` for details map)
5. `debug_state_system` (allowlisted keys / `allowlist_profile`)

Record anomalies as hypotheses with evidence, not as automatic root causes.

### 4. Config angle

If the complaint is post-deploy, or drift is plausible:

1. `drupal-config-intelligence` `detect_config_drift` / `summarize_deployment_risk` when
   bootstrap works. Treat `drift_count: null`, warnings, or sync-only evidence as incomplete.
2. Hand detailed gate work to `config-deploy-gate`. Do not import config here.

### 5. Code angle (available without bootstrap)

1. Take the strongest error string / class / file from logs.
2. `local-memory-search`: `search_hybrid` or `search_keyword` on that string after
   `index_status`.
3. Use `trace_path` / `find_callers` only for real PHP symbols when walking from a fatal
   toward an entry point.
4. `drupal-codebase-introspect` `trace_runtime_to_code` to map a runtime symbol from a
   stack trace to a file. Filter finder noise yourself; do not trust a derived `module`
   field.
5. Once a suspect file/entity is mapped, `drupal-codebase-introspect`
   `trace_code_references` gives the static inbound edges (what else touches it) so a
   regression is correlated to its blast radius, not read in isolation. Unsupported dynamic
   references stay explicit gaps.
6. If the incident is tied to a recent test or deploy run, correlate against that run's
   evidence (e.g. `drupal-testing` artifacts for a known `test_run_id`) rather than
   re-deriving it. Never invent a run id.
7. Search prior art in the repo (and project memory if available) for the same failure.

### 6. Rank hypotheses

Order by evidence strength:

- **Strong**: multi-probe agreement (e.g. curl 502 + appserver symptoms) or a stack trace
  mapped to a concrete file
- **Moderate**: watchdog/ops anomaly aligned with the time window, or incomplete config risk
- **Weak**: single-tool anomaly, truncated search, or prior-art similarity only
- **Ruled out**: contradicted by a dedicated probe (name the probe)

Every hypothesis must state which evidence lane produced it and which blind spots remain.

## Report

Return Markdown in the response unless the user names a file path. Do not modify the site.

Include:

1. Lane / bootstrap + HTTP (first line)
2. Probe results (bootstrap, HTTP status class)
3. Ranked hypotheses with evidence and strength
4. Watchdog / runtime-log coverage notes (dblog unavailable, any
   `LOG_SOURCE_UNAVAILABLE` from `inspect_runtime_logs`, log unread, etc.)
5. Subsystem anomalies worth a human look
6. Config handoff status (none / suspected / handed to config-deploy-gate)
7. Code pointers (file paths) when mapped
8. Explicit list of actions NOT taken (no cache clear, no restart, no config revert)
9. Suggested next diagnostic step only — not a remediation script

Never claim the fatal is identified solely because watchdog was empty.
