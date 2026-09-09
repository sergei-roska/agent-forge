# Drupal foundation subagents - install pack

Phase 1 evidence investigators for Cursor (`.cursor/agents/`).

## Files

| Install spec (feed to Agent in target project) | Creates |
|---|---|
| [`install-code-investigator.md`](install-code-investigator.md) | `.cursor/agents/code-investigator.md` |
| [`install-runtime-investigator.md`](install-runtime-investigator.md) | `.cursor/agents/runtime-investigator.md` |
| [`install-deploy-investigator.md`](install-deploy-investigator.md) | `.cursor/agents/deploy-investigator.md` |

Canonical agent bodies also live under [`templates/`](templates/) (same content as the install payloads).

## How to install in a working Drupal project

1. Copy one install spec into the target project chat (or `@`-attach it).
2. Message: `Execute this install spec exactly.`
3. Repeat for the other two specs (separate chats or same chat, one after another).

Each spec is self-contained and forbids questions.

## Prerequisites in the target project

MCP servers must be available as named in the agent prompts:

- code: `drupal-codebase-introspect`, `local-memory-search`
- runtime: `drupal-runtime-inspect`, `drupal-content-model` (ops preflight optional)
- deploy: `drupal-config-intelligence`, `drupal-operations-debug`

Install specs do **not** configure MCP; wire servers separately.

## Full design doc

See [`../../drupal-subagent-specifications.md`](../../drupal-subagent-specifications.md) for Phase 1 contracts and Phase 2 backlog.
