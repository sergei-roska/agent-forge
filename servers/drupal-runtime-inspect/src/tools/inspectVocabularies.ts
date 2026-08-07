import { SharedArgsSchema, buildEnvelope, type ToolDefinition } from '@agent-forge/mcp-core';
import { RuntimeResolver } from '../runtime/runtimeResolver.js';

export const inspectVocabulariesTool = (rootDir: string): ToolDefinition => ({
  name: 'inspect_vocabularies',
  description: 'List live taxonomy vocabularies (vid, name). Use for a quick existence check. Do NOT use as the editorial taxonomy model entrypoint before reference analysis (→ content-model:inspect_taxonomy_models).',
  inputSchema: SharedArgsSchema.shape,
  handler: async (args) => {
    const resolver = new RuntimeResolver(rootDir);
    const data = await resolver.inspectVocabularies();

    return buildEnvelope({
      summary: `Found ${data.items.length} vocabularies.`,
      data: data,
      source: 'runtime',
      verbosity: args.verbosity,
    });
  },
});
