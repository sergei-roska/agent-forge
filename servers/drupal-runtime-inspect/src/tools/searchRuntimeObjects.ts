import { z } from 'zod';
import { buildEnvelope, type ToolDefinition } from '@agent-forge/mcp-core';
import { RuntimeResolver } from '../runtime/runtimeResolver.js';

export const searchRuntimeObjectsTool = (rootDir: string): ToolDefinition => ({
  name: 'search_runtime_objects',
  description: 'Broad discovery across entity types + modules when object kind is UNKNOWN (≤5 hits each). Use as a first probe. Do NOT use when the type is already known — prefer specific inspect_*.',
  inputSchema: {
    query: z.string().describe('Substring to match entity_type_id or module machine_name.'),
  },
  handler: async (args) => {
    const resolver = new RuntimeResolver(rootDir);
    const data = await resolver.searchRuntimeObjects(args.query as string);

    return buildEnvelope({
      summary: `Search results for "${args.query}".`,
      data: data,
      source: 'runtime',
      verbosity: 'normal',
    });
  },
});
