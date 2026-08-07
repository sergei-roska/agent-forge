import { SharedArgsSchema, buildEnvelope, type ToolDefinition } from '@agent-forge/mcp-core';
import { ContentModelAdapter } from '../model/contentModel.js';
import type { DrupalClient } from '@agent-forge/drupal-api-client';

export const inspectTaxonomyModelsTool = (client: DrupalClient): ToolDefinition => ({
  name: 'inspect_taxonomy_models',
  description: 'List taxonomy vocabularies for editorial model entry. Use before term count or entity-reference analysis. Do NOT use for a quick runtime existence check only (→ drupal-runtime-inspect:inspect_vocabularies).',
  inputSchema: SharedArgsSchema.shape,
  handler: async (args) => {
    const adapter = new ContentModelAdapter(client);
    const data = await adapter.listTaxonomyModels();

    return buildEnvelope({
      summary: `Found ${data.length} taxonomy models.`,
      data,
      source: 'runtime',
      verbosity: args.verbosity,
    });
  },
});

