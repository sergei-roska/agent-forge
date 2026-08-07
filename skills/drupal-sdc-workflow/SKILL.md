---
name: drupal-sdc-workflow
description: >-
  Активируется при: components/, *.component.yml, SDC Twig compose/override, props/slots,
  libraryOverrides, replaces, SDC schema-first authoring. Предназначен для design/create/
  compose/validate Single-Directory Components. НЕ активировать для: wrong-template
  diagnosis of legacy theme hooks (→ render-path-debugger), cacheability audits
  (→ cacheability-access-auditor), or generic Drush module scaffold (→ drupal-cli-scaffold).
---

# Drupal Single-Directory Components Workflow

## Goal

Every component should be consistent with the rest of this project's theme, not just correct in isolation.

## Activation Triggers

Activate this skill when the task involves any of the following:

- adding or editing files under `components/`
- creating or updating `*.component.yml`, `*.twig`, `*.css`, or `*.js` for an SDC
- replacing legacy template fragments with SDC composition
- deciding between props, slots, `include()`, `embed`, or render-array usage
- overriding an upstream component or its assets
- defining schema, `libraryOverrides`, or `replaces`
- reviewing SDC usage for isolation, reuse, or override safety

If the task is mainly about accessibility semantics or keyboard behavior inside the component, pair this skill with `a11y-frontend-twig`.

## Scope and Status

- Scope: Drupal 10/11 SDC work in themes and modules.
- Status: active
- Bias: theme-first delivery unless the task clearly belongs in a reusable module.
- Excluded: broad design-system governance, Storybook setup, or frontend build tooling unless explicitly requested.

## Retrieval Model

Two tracks answer different questions. Neither replaces the other, and neither replaces just knowing SDC basics (props, slots, `component.yml`, `{provider}:{component}` addressing) — assume that part is already known.

**Spec track — "what does SDC actually support right now, and what's the documented-correct shape?"**
Use Context7 (`/drupal/drupal`) or the Drupal.org docs below for anything version-sensitive or anything not already established in this codebase — schema syntax, variant support, the render-element API, override mechanics. Don't hardcode version-gated facts here; they go stale, and Context7's answer can still be for a different minor than what this project runs — cross-check against the project's actual installed core version before relying on either. Ask instead of trusting memory on:
- current SDC schema/`component.yml` syntax
- whether variants, or a given API, are supported on the project's actual installed Drupal version
- the PHP render-element pattern for assembling a component from a render array

Docs: [Main Guide](https://www.drupal.org/docs/develop/theming-drupal/using-single-directory-components) · [Props and Slots](https://www.drupal.org/docs/develop/theming-drupal/using-single-directory-components/what-are-props-and-slots-in-drupal-sdc-theming) · [API](https://www.drupal.org/docs/develop/theming-drupal/using-single-directory-components/api-for-single-directory-components)

**Local-state track — "what does this project already do, and what would be inconsistent with it?"**
Context7 cannot answer this; it doesn't know this codebase. If not connected, fall back to `grep`/`find` over `components/` and say so in the output rather than skipping the check.
- **`drupal-render-theming`** MCP — `inspect_sdc_components` for the live component registry (existing names, providers, prop/slot shapes); `inspect_theme_state` for the active theme, admin theme, and base-theme chain. Requires a booted Drupal; if unavailable, read `*.component.yml` files directly.
- **`drupal-runtime-inspect`** MCP — `inspect_themes` for the installed theme list (`machine_name`, `name`, `is_default`). Not on `drupal-render-theming`. Same bootstrap requirement as above.
- **`local-memory-search`** MCP — call `index_status` first. To match this theme's prop/slot naming and SCSS layout, pick a seed repo-relative `file_path` of an existing component (`*.component.yml` or its Twig), then call `search_similar` with that `file_path` (optional `function_name`). `search_similar` needs a stored vector for the seed — if `index_status` shows incomplete embeddings, or the call returns `INDEX_UNAVAILABLE` / no seed chunk, fall back to `search_keyword` or filesystem search over `components/` and say so. Do not treat a vector-less miss as "nothing similar exists."
- **`web-observe-capture`** MCP — only when converting existing rendered markup into an SDC, to capture the source DOM/visual reference. Always `close_page_session` for any session you `open_page_session` (there is no list-leaked-sessions tool). Confirm landing via `title`, not `url` — `open_page_session` echoes the requested URL in `url` even when redirects change the page.

See `references/sdc-risk-map.md` for this project's standing positions where they diverge from or aren't obvious from the spec.

## Project Conventions (house rules, not Drupal defaults)

These are deliberate choices, not platform behavior — don't cite them as "how Drupal works":

- `include()` is preferred over the `{% include %}` tag.
- Isolated composition is this project's safe default — Drupal's actual default is to inherit
  the parent Twig context. Two different constructs, don't conflate them:
  `include('provider:component', with_context: false)` (an argument to the function) vs
  `embed 'provider:component' only` (a keyword on the tag).
- No `|raw` in component templates or call sites as a substitute for a slot, even when it's faster.

## Legacy-Pattern Traps

Where SDC deliberately diverges from a heavily-documented classic Drupal pattern, worth
stating explicitly because the old pattern's sheer volume in training data and prior art
pulls toward it out of habit, even when the newer rule is known. One entry so far — add more
here as they're found rather than opening a new section per trap.

- **The SDC component template has no `hook_preprocess_HOOK`.** That's specific to the
  template, not a ban on preprocessing in general — shaping data before it reaches the
  component, in the calling code or render array, is normal and expected. Reaching for a
  preprocess hook to shape data *inside* the component boundary is the classic-theming reflex
  to avoid; pass the shaped data through props or slots instead.

## Workflow

1. **Place.** `components/` directory, self-contained per component, ASCII stable machine names. `{name}.twig`, not `.html.twig`.
2. **Contract first.** Write/update `*.component.yml` before touching Twig. If there are no props, declare that explicitly as an empty schema object rather than omitting the section — confirm the exact shape via Context7, a bare `props:` key is not the same thing as a valid empty schema.
3. **Twig.** Isolated composition per the Project Conventions above. Pass rich markup/nested components through slots, not string props.
4. **Assets.** Component-local by default; `libraryOverrides` in the component definition for extra deps; theme-level `libraries-override`/`libraries-extend` only for changing an upstream library.
5. **Override boundaries.** Only themes can override or replace another component via `replaces`; modules can still define their own components, just not override someone else's. Before using `replaces` or a variant, confirm current-version support via the spec track.
6. **Validate.** Run the checklist below before considering the change done.

## Validation Checklist

1. `*.component.yml` exists and matches the component machine name.
2. Required props are declared and exercised by at least one real call site.
3. Slot content renders through `embed`/slot variables, not escaped string props.
4. The component was actually called with `with_context: false` / `embed ... only` and no matching parent variables in scope, and still renders correctly — verified by calling it that way, not by eyeballing the template.
5. Asset attachments resolve from the intended library source, loaded exactly once.
6. No new `|raw` shortcut was introduced where a slot would be correct.
7. Cache rebuild completed through the project's standard command path.
8. If replacement is involved, `replaces` and schema compatibility were both reviewed against the current Drupal version.
9. Component registration reconfirmed post-rebuild via `inspect_sdc_components` (or a real call-site render if MCP is unavailable) — this is a live-registry check, not a substitute for 1–7.

## References

- `references/sdc-risk-map.md` — this project's standing positions, kept separate from anything Context7 already covers.
- Pair with `a11y-frontend-twig` when markup or interaction semantics are part of the change.
