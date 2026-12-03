# Agent Forge

Agent Forge is a pnpm monorepo for building, testing, and shipping Model Context Protocol (MCP) servers and specialized agent tools. The workspace is centered on Drupal ecosystem intelligence, local codebase memory, and browser-based observation.

## Workspace Layout

### `packages/`
Shared libraries and infrastructure used across the workspace:
- `mcp-core` - shared MCP contracts, envelope helpers, and base types.
- `browser-observer` - browser observation utilities.
- `drupal-api-client` - Drupal API client helpers.
- `filesystem-index` - local filesystem indexing helpers.

### `servers/`
Deployable MCP servers:
- `drupal-codebase-introspect` - static Drupal codebase introspection and symbol mapping.
- `drupal-config-intelligence` - Drupal config lifecycle, drift, and deployment safety analysis.
- `drupal-content-model` - editorial structure, relationships, and moderation inspection.
- `drupal-operations-debug` - runtime diagnostics, logs, queues, cron, and health state.
- `drupal-render-theming` - template resolution, preprocess chains, SDCs, and layout inspection.
- `drupal-runtime-inspect` - runtime Drupal entity, field, module, theme, and permission inspection.
- `drupal-testing` - test capability inspection, discovery, deterministic selection, safe execution, quality checks, scaffolding, and artifacts.
- `drupal-sandbox` - **optional, disabled-by-default** controlled-mutation boundary: opaque snapshots and disposable-clone create/restore/destroy behind an explicit opt-in gate.
- `local-memory-indexer` - write-only local indexing and embedding pipeline.
- `local-memory-search` - read-only local retrieval, context packs, and diagnostics.
- `web-observe-capture` - browser screenshots and DOM/layout observation.

### `standalone/`
Standalone bundle distributions for standalone execution and publishing.

### `skills/`
Specialized agent skills and workflow blueprints for Drupal operations, testing, and architectural analysis.

## Installation and Configuration

### For AI Agents (Automated Setup)
If you are an AI Coding Agent, you can install and configure the MCP servers for the user:

1. **Install Globally**: Run the following command to install the server packages on the user's machine:
   ```bash
   npm install -g @drupal-forge/server-codebase-introspect @drupal-forge/server-config-intelligence @drupal-forge/server-content-model @drupal-forge/server-operations-debug @drupal-forge/server-render-theming @drupal-forge/server-runtime-inspect @drupal-forge/server-testing @drupal-forge/server-web-observe-capture @local-memory/indexer @local-memory/search
   ```

   The optional controlled-mutation sandbox is installed separately and is **disabled by default** (enabling it is a separate, explicit decision - see `servers/drupal-sandbox/README.md`):
   ```bash
   npm install -g @drupal-forge/server-sandbox
   ```

2. **Configure Client**: Read the unified JSON configuration in the next section and merge/append it into the user's MCP client configuration file (e.g. `~/.config/Claude/claude_desktop_config.json` on Linux/macOS, or `%APPDATA%/Claude/claude_desktop_config.json` on Windows).

---

### Unified MCP Configuration (via npm/npx)

Add the following block to your MCP client configuration (e.g. `claude_desktop_config.json` or Cursor settings) to enable the servers immediately without downloading the source code:

```json
{
  "mcpServers": {
    "drupal-codebase-introspect": {
      "command": "npx",
      "args": ["-y", "@drupal-forge/server-codebase-introspect"]
    },
    "drupal-config-intelligence": {
      "command": "npx",
      "args": ["-y", "@drupal-forge/server-config-intelligence"]
    },
    "drupal-content-model": {
      "command": "npx",
      "args": ["-y", "@drupal-forge/server-content-model"]
    },
    "drupal-operations-debug": {
      "command": "npx",
      "args": ["-y", "@drupal-forge/server-operations-debug"]
    },
    "drupal-render-theming": {
      "command": "npx",
      "args": ["-y", "@drupal-forge/server-render-theming"]
    },
    "drupal-runtime-inspect": {
      "command": "npx",
      "args": ["-y", "@drupal-forge/server-runtime-inspect"]
    },
    "drupal-testing": {
      "command": "npx",
      "args": ["-y", "@drupal-forge/server-testing"]
    },
    "local-memory-indexer": {
      "command": "npx",
      "args": ["-y", "@local-memory/indexer"]
    },
    "local-memory-search": {
      "command": "npx",
      "args": ["-y", "@local-memory/search"]
    },
    "web-observe-capture": {
      "command": "npx",
      "args": ["-y", "@drupal-forge/server-web-observe-capture"]
    }
  }
}
```

*Optional:* to also enable the controlled-mutation sandbox (disabled by default until `.drupal-sandbox.json` sets `"enabled": true`), add:

```json
{
  "mcpServers": {
    "drupal-sandbox": {
      "command": "npx",
      "args": ["-y", "@drupal-forge/server-sandbox"]
    }
  }
}
```

*Note: For the local memory servers (`local-memory-indexer` and `local-memory-search`), see the server READMEs for Ubuntu keyring setup. Environment variables take precedence; existing key files remain supported. By default, the servers use `qwen/qwen3-embedding-8b` for vector embeddings (4096 dimensions), `meta-llama/llama-3.2-3b-instruct:free` for chunk enrichment, and `qwen/qwen3-reranker-8b` for query-time re-ranking. Adjust the index storage path via `LOCAL_VECTOR_SEARCH_DATA_ROOT` if needed (defaults to `~/.agent-forge/local-memory-search`).*

## License

Apache License 2.0.
