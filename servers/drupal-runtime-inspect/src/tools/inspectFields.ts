import { z } from 'zod';
import { SharedArgsSchema, buildEnvelope, type ToolDefinition } from '@agent-forge/mcp-core';
import { RuntimeResolver } from '../runtime/runtimeResolver.js';

export const inspectFieldsTool = (rootDir: string): ToolDefinition => ({
  name: 'inspect_fields',
  description: 'List live field DEFINITIONS for an entity type (base fields if bundle omitted; all fields when bundle set). Returns field_name, field_type, label, required, translatable, provider. Use when confirming registered field_name/type/required/translatable. Do NOT use for editorial usage aggregation across bundles or reference target mapping (→ content-model:inspect_field_usage / inspect_reference_graph).',
  inputSchema: {
    ...SharedArgsSchema.shape,
    entity_type_id: z.string().describe('Entity type machine_name. Examples: node, user, taxonomy_term.'),
    bundle: z.string().optional().describe('Bundle machine_name. Examples: article, page. Omit for base fields only.'),
  },
  handler: async (args) => {
    const resolver = new RuntimeResolver(rootDir);
    const data = await resolver.inspectFields(args.entity_type_id as string, args.bundle as string);

    return buildEnvelope({
      summary: `Found ${data.items.length} fields for "${args.entity_type_id}"${args.bundle ? ` (bundle: ${args.bundle})` : ''}.`,
      data: data,
      source: 'runtime',
      verbosity: args.verbosity,
    });
  },
});
