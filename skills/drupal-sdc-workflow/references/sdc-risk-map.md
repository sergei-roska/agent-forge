# Drupal SDC — This Project's Standing Positions

Everything about what SDC *supports* belongs in Context7 (`/drupal/drupal`) or the docs below —
that's version-sensitive and would go stale if copied here. This file only holds positions
this project has taken where the spec allows more than one approach, or where a mistake here
is easy and expensive.

## Source Set

See `SKILL.md` § Retrieval Model for the core doc links. One addition specific to this
reference: [Annotated `component.yml`](https://www.drupal.org/docs/develop/theming-drupal/using-single-directory-components/annotated-example-componentyml).

## Practical Standard for This Repository

- Treat schema as mandatory even where core doesn't strictly enforce it — Drupal allows a
  component to omit schema and still register; this project doesn't allow that, because a
  component without schema can't use `replaces` to override or be overridden later.
- Isolated composition (`with_context: false` / `embed ... only`) as the safe default — a
  house rule, not the platform default; see `SKILL.md` § Project Conventions for the exact
  syntax of each.
- `enforce_prop_schemas: true` in the theme `.info.yml` for design-system-oriented themes, so
  schema drift throws when the component is used, instead of silently rendering with the
  wrong data.
- Component-local assets by default; broadening to `core/components.all` is a deliberate
  performance decision, not a default reflex.
- PHP/render-array assembly goes through the SDC render element, not manual Twig composition.
  This is the documented pattern for preserving `#cache`/`#attached` through the component
  boundary (confirm the exact current syntax via Context7, this is version-sensitive) — not
  claimed as the only technically possible route, but the one this project standardizes on.
