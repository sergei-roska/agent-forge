---
name: render-path-debugger
description: >-
  Активируется при: wrong template, wrong markup, empty region, missing theme suggestion,
  preprocess variables missing, library not attached, block in wrong region, "почему так
  рендерится", Twig override not winning, SDC not appearing (diagnose only). Предназначен
  для render-path diagnosis via render-theming (+ web-observe when pixels/DOM matter).
  НЕ активировать для: cache context/tag security mismatches (→ cacheability-access-auditor),
  SDC authoring workflow (→ drupal-sdc-workflow), site-wide outage triage (→ incident-triage),
  implementing Twig/theme fixes.
---

# Drupal Render Path Debugger

Answer "why is this rendering the wrong template / the wrong markup / no markup at
all?" Diagnose only. Do not implement the fix in this skill.

Load [`../_shared/mcp-lane-preflight.md`](../_shared/mcp-lane-preflight.md). This skill
needs bootstrap for `drupal-render-theming` and a successful HTTP probe for delivered
output. Use `web-observe-capture` when pixels/DOM/layout matter. Always run the HTTP
probe when the complaint is user-visible.

## Guardrails

- Remain report-only. Do not edit templates, preprocess, libraries, block placements, or
  theme settings. Hand fixes to a human or `drupal-twig`.
- Split evidence by question:
  - **HTTP status** → Bash `curl` (HTTP probe), independent of browser observation.
  - **Delivered source / Twig debug comments** → the raw HTTP response body.
  - **Rendered DOM, computed layout, screenshots** → `web-observe-capture`.
- Keep curl and browser request context aligned: URL, host, query, language, cookies and
  authentication. If that cannot be done, compare them as different observations, not as
  a Drupal render divergence.
- Twig debug comments are part of delivered HTML. A bounded browser snapshot may omit
  comment nodes; do not claim that browsers strip them from the DOM.
- Always `close_page_session` for every session you open, including on early exit.
- Do not trust an echoed requested URL as the landing URL. Confirm navigation from
  observed page evidence and the independent HTTP probe; silent redirects are possible.
- Branch browser failures on `isError`, not on inventing a Drupal `ok` envelope.
- Call `local-memory-search` `index_status` before search. State keyword-only mode when
  embeddings are incomplete.
- Cross-check runtime preprocess chains against `drupal-codebase-introspect`
  `find_preprocess_functions` to catch functions defined but not firing. Filter static
  finder noise yourself.
- Verify theme/API details against current docs and the project's Drupal 10/11 target when
  a finding depends on version-sensitive theme behavior. Do not hardcode volatile theme
  engine facts.

## Workflow

### 1. Fix the symptom and lane

1. Record the exact route or URL, theme, expected vs observed markup/template, and whether
   Twig debug is expected to be on.
2. Run preflight: `drupal-operations-debug` `debug_environment_summary`, then Bash `curl`.
3. If curl is 502/503/timeout: that is the finding (appserver/proxy). Stop the render
   chain until serving is restored.
4. If curl is 500: note application failure; continue only as far as logs/render tools
   still help.
5. If bootstrap fails, mark render-registry steps unavailable.

### 2. Template resolution

When bootstrap works, using `drupal-render-theming`:

1. When the symptom has a supported node or block target, open with `summarize_render_path`
   on it. One call returns theme hook, resolved template, preprocess count and attached
   libraries — it names the hook that steps 2–3 and section 3 need, and its counts show
   which later surface is worth drilling into. Skip it when the symptom is a route with no
   node/block target, and do not read cacheability into its output.
2. `trace_template_resolution` and `inspect_template_suggestions` accept a theme hook,
   not the full HTTP request context. Use them as registry-level baseline evidence, not
   proof of the route-specific winner or generated suggestion set.
3. If Twig debug is on, read the raw response comments for the actual request. `THEME
   HOOK`, `FILE NAME SUGGESTIONS`, and `BEGIN OUTPUT` identify the delivered hook,
   suggestions, and selected file. Explain differences from the registry baseline without
   assuming either tool modeled the request.

### 3. Preprocess chain

1. `drupal-render-theming` `find_preprocess_chain` for the theme hook — execution order.
2. `drupal-codebase-introspect` `find_preprocess_functions` for definitions that should
   touch the hook but may not be firing.
3. Record gaps (defined but absent from runtime chain) as hypotheses, not as automatic
   root causes.

### 4. Render structure, libraries, placement

Use only the tools that match the symptom:

1. `inspect_render_array` for the array structure — node/block targets only, so mark this
   surface unavailable when the route has no supported target ID. Do not re-run
   `summarize_render_path` if section 2 already did. Neither tool supports a cacheability
   conclusion (`#cache` / `#attached` are stripped from previews).
2. `inspect_library_attachments` — also node/block only, when markup is present but CSS/JS
   is missing.
3. `inspect_blocks_and_regions` — wrong or empty region / block placement.
4. `inspect_theme_state` (`drupal-render-theming`) and `inspect_themes`
   (`drupal-runtime-inspect`) when the active theme or negotiation is in doubt.
   `inspect_themes` is not on the render-theming server.

### 5. Delivered output

1. **Status**: already from the HTTP probe.
2. **Source markup**: curl the response body when the question is what Drupal emitted.
3. **Rendered result**, when pixels/DOM/layout matter, use `web-observe-capture`:
   - `open_page_session`
   - `capture_page_snapshot` for a bounded structural snapshot
   - `inspect_dom_excerpt` for the suspect selector
   - `inspect_layout` when markup exists but nothing is visible
   - `capture_region_screenshot` / viewport / full-page when useful
   - `close_page_session` for every opened session, including on early exit
4. Confirm the observed page and request context from page evidence (`title`) and the
   independent HTTP probe, not from the echoed requested `url` alone.

### 6. Repo search

After naming the theme hook / template stem:

1. `local-memory-search` `search_hybrid` or `search_keyword` for templates, preprocess, and
   suggestion alters mentioning it (custom and contrib paths as needed).
2. Prefer exact names over vague semantic matches when the index is only partially
   embedded.

### 7. Name the divergence

Build the ordered chain and mark the first break:

`route -> theme hook -> suggestions -> winning template -> preprocess order -> render
structure / libraries / placement -> delivered markup`

## Report

Return Markdown in the response unless the user names a path. Do not modify theme code.

Include:

- symptom, URL/route, theme, bootstrap / HTTP lane
- curl status class and whether Twig debug comments were available
- ordered chain with the divergence point named
- preprocess defined-but-not-firing gaps, if any
- browser evidence summary (selectors, layout facts, screenshot paths if captured)
- session close confirmation
- handoff: human or `drupal-twig` for the fix; this skill stops at diagnosis

Never claim the template is correct solely because a browser session opened, and never
claim the site is down solely because a Drush render tool failed.

## Structured contract for `dev-validatecode` routing

When invoked as a specialist subagent by `dev-validatecode` (see `New-MCP-Servers.md` §4
step 9), this skill runs under a structured contract *in addition to* the report above. The
guardrails and workflow prose above remain the source of truth for *how* the analysis is
performed; this section only defines the calling contract.

### Accepted Input

- `validation_run_id` — the orchestration run this call belongs to (scopes `qa/runs/<validation-run-id>/`).
- `requirement_ids[]` — requirement IDs (at their current revision) this call must evaluate.
- `changeset_slice` — only the changed paths/surfaces routed to this specialist, never the whole changeset.

Evaluate only the provided slice and requirements. Missing upstream evidence is a coverage
limitation, never silently reconstructed.

### Structured Output

Return the normal Markdown report AND a compact structured result:

- `specialist_id`: `render-path-debugger`
- `verdict`: `PASS` | `FAIL` | `BLOCKED` | `DEGRADED` | `NOT_RUN` (aggregate precedence `FAIL` > `BLOCKED` > `PASS`; a degraded or non-executable check is never promoted to `PASS`). A capture-only screenshot without DOM/assertion or baseline comparison is `BLOCKED` for automated purposes.
- `findings[]` — each with location, evidence, severity, and the `requirement_id` it bears on.
- `coverage_notes` — surfaces/requirements not fully evaluated and why (e.g. HTTP unreachable, browser rung unavailable).
- `artifact_path` — path under `qa/runs/<validation-run-id>/` where this specialist's detailed artifact was written.

Persist the artifact; do not collapse degraded coverage into success.
