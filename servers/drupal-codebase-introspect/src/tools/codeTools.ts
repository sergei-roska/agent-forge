import { z } from 'zod';
import { buildEnvelope, type ToolDefinition, SharedArgsSchema } from '@agent-forge/mcp-core';
import { PhpScanner } from '../repo/phpSymbols.js';
import { YamlScanner } from '../repo/yamlFiles.js';
import { YamlServices } from '../repo/yamlServices.js';
import { YamlRoutes } from '../repo/routes.js';
import { ModuleRepository } from '../repo/modules.js';
import { HookResolver } from '../resolvers/hooks.js';
import { ServiceResolver } from '../resolvers/services.js';
import { EventResolver } from '../resolvers/events.js';
import { PluginResolver } from '../resolvers/plugins.js';
import { FormResolver } from '../resolvers/forms.js';
import { ControllerResolver } from '../resolvers/controllers.js';
import { PreprocessResolver } from '../resolvers/preprocess.js';
import { DrushResolver } from '../resolvers/drush.js';
import { RuntimeTraceResolver } from '../resolvers/runtimeTrace.js';
import { collectChangeset, type ClassifyMode } from '../repo/changeset.js';
import { buildChangesetItems, deriveSpecialistRoutes } from '../analysis/surfaces.js';
import { traceReferences } from '../resolvers/referenceTrace.js';

// Cache instances to maintain fast lookups across requests in the same session
let phpScanner: PhpScanner;
let yamlScanner: YamlScanner;

function getInstances(rootDir: string) {
  if (!phpScanner) phpScanner = new PhpScanner(rootDir);
  if (!yamlScanner) yamlScanner = new YamlScanner(rootDir);
  
  const yamlServices = new YamlServices(yamlScanner);
  const yamlRoutes = new YamlRoutes(yamlScanner);
  const modules = new ModuleRepository(yamlScanner);
  
  const hooks = new HookResolver(phpScanner);
  const services = new ServiceResolver(yamlServices);
  const events = new EventResolver(phpScanner);
  const plugins = new PluginResolver(phpScanner);
  const forms = new FormResolver(phpScanner, yamlRoutes);
  const controllers = new ControllerResolver(phpScanner, yamlRoutes);
  const preprocess = new PreprocessResolver(phpScanner);
  const drush = new DrushResolver(phpScanner);
  const runtimeTrace = new RuntimeTraceResolver(controllers, services, hooks, preprocess, plugins, forms, events);

  return { modules, hooks, services, events, plugins, forms, controllers, preprocess, drush, runtimeTrace };
}

export const listCustomModulesTool = (rootDir: string): ToolDefinition => ({
  name: 'list_custom_modules',
  description: 'List filesystem custom modules under modules/custom/ (machine_name, path, package). Use when orienting custom code or narrowing a static scan. Do NOT use to check whether a module is enabled at runtime (→ drupal-runtime-inspect:inspect_modules).',
  inputSchema: {
    query: z.string().optional().describe('Filter by machine_name or name substring (case-insensitive).'),
  } as any,
  handler: async (args) => {
    try {
      const { modules } = getInstances(rootDir);
      const data = await modules.listCustomModules(args.query as string);
      return buildEnvelope({
        summary: `Found ${data.length} custom modules.`,
        data,
        source: 'codebase',
      });
    } catch (e: any) {
      return buildEnvelope({ summary: `Error: ${e.message}`, data: [], source: 'codebase' });
    }
  },
});

export const findHookImplementationsTool = (rootDir: string): ToolDefinition => ({
  name: 'find_hook_implementations',
  description: 'Find hook_N implementations via static PHP scan. Returns symbol (full function name), file_path, line, module, confidence. Use when you know the hook suffix.',
  inputSchema: {
    hook_name: z.string().describe('Hook suffix without hook_ prefix. Examples: node_insert, form_alter.'),
    module: z.string().optional().describe('Exact module machine_name to restrict results. Omit to search all custom modules.'),
    limit: z.number().optional().describe('Max results. Integer ≥1.'),
  } as any,
  handler: async (args) => {
    try {
      const { hooks } = getInstances(rootDir);
      const data = await hooks.findImplementations(args.hook_name as string, args.module as string, args.limit as number);
      return buildEnvelope({
        summary: `Found ${data.length} implementations for hook_${args.hook_name}.`,
        data,
        source: 'codebase',
      });
    } catch (e: any) {
      return buildEnvelope({ summary: `Error: ${e.message}`, data: [], source: 'codebase' });
    }
  },
});

export const findServiceDefinitionsTool = (rootDir: string): ToolDefinition => ({
  name: 'find_service_definitions',
  description: 'Static scan of *.services.yml → service_id, class FQCN, file_path. Use when you need the DEFINING YAML/class path without bootstrap. Do NOT use for live DI container resolution (→ inspect_services) or blast-radius who-uses (→ trace_code_references).',
  inputSchema: {
    service_id: z.string().optional().describe('Exact service ID (equality match). Example: entity_type.manager.'),
    class_name: z.string().optional().describe('Substring of PHP class FQCN (case-sensitive). Example: NodeStorage.'),
  } as any,
  handler: async (args) => {
    try {
      const { services } = getInstances(rootDir);
      const data = await services.findDefinitions(args.service_id as string, args.class_name as string);
      return buildEnvelope({
        summary: `Found ${data.length} service definitions.`,
        data,
        source: 'codebase',
      });
    } catch (e: any) {
      return buildEnvelope({ summary: `Error: ${e.message}`, data: [], source: 'codebase' });
    }
  },
});

export const findEventSubscribersTool = (rootDir: string): ToolDefinition => ({
  name: 'find_event_subscribers',
  description: 'List EventSubscriber classes via static PHP scan. Returns class, file_path, module, confidence, events (always ["unknown (static analysis limitation)"] — exact event extraction requires runtime). event_name filters by raw file content substring.',
  inputSchema: {
    event_name: z.string().optional().describe('Raw substring to search inside the subscriber file content (event class name or string literal). Omit to list all subscribers.'),
  } as any,
  handler: async (args) => {
    try {
      const { events } = getInstances(rootDir);
      const data = await events.findSubscribers(args.event_name as string);
      return buildEnvelope({
        summary: `Found ${data.length} event subscribers.`,
        data,
        source: 'codebase',
      });
    } catch (e: any) {
      return buildEnvelope({ summary: `Error: ${e.message}`, data: [], source: 'codebase' });
    }
  },
});

export const findPluginClassesTool = (rootDir: string): ToolDefinition => ({
  name: 'find_plugin_classes',
  description: 'Find @Plugin annotated classes via static PHP scan. Returns plugin_type (internal symbol name), plugin_id (from arg or "extracted-via-static" when omitted), class (short name from filename), file_path, module, confidence. plugin_type matches against the symbol name heuristically; plugin_id searches raw file content for quoted string.',
  inputSchema: {
    plugin_type: z.string().optional().describe('Fragment matched against the internal plugin symbol name. Examples: Block, FieldWidget, migrate.source.'),
    plugin_id: z.string().optional().describe('Plugin ID string to search for inside file content (heuristic). Example: my_block.'),
  } as any,
  handler: async (args) => {
    try {
      const { plugins } = getInstances(rootDir);
      const data = await plugins.findClasses(args.plugin_type as string, args.plugin_id as string);
      return buildEnvelope({
        summary: `Found ${data.length} plugin classes.`,
        data,
        source: 'codebase',
      });
    } catch (e: any) {
      return buildEnvelope({ summary: `Error: ${e.message}`, data: [], source: 'codebase' });
    }
  },
});

export const findFormClassesTool = (rootDir: string): ToolDefinition => ({
  name: 'find_form_classes',
  description: 'Locate form classes (FormBase/ConfigFormBase) via static PHP scan and routes referencing them. Returns class, form_base (always "FormBase (Static Assumption)"), file_path, route_names, confidence. Omit class_name to list all detected form classes.',
  inputSchema: {
    class_name: z.string().optional().describe('Exact PHP short class name (not FQCN, equality match). Omit to list all form classes. Example: NodeTypeForm.'),
  } as any,
  handler: async (args) => {
    try {
      const { forms } = getInstances(rootDir);
      const data = await forms.findClasses(args.class_name as string);
      return buildEnvelope({
        summary: `Located ${data.length} form classes matching ${args.class_name}.`,
        data,
        source: 'codebase',
      });
    } catch (e: any) {
      return buildEnvelope({ summary: `Error: ${e.message}`, data: [], source: 'codebase' });
    }
  },
});

export const findControllerHandlersTool = (rootDir: string): ToolDefinition => ({
  name: 'find_controller_handlers',
  description: 'Map *.routing.yml → controller class/method/PHP file. Use for static route→code mapping. Do NOT use for the live Symfony route table (→ inspect_routes).',
  inputSchema: {
    route_name: z.string().optional().describe('Exact route name (equality match). Example: entity.node.canonical.'),
    path: z.string().optional().describe('URL path substring (case-sensitive). Example: /admin/config.'),
  } as any,
  handler: async (args) => {
    try {
      const { controllers } = getInstances(rootDir);
      const data = await controllers.findHandlers(args.route_name as string, args.path as string);
      return buildEnvelope({
        summary: `Located ${data.length} route-to-controller mappings.`,
        data,
        source: 'codebase',
      });
    } catch (e: any) {
      return buildEnvelope({ summary: `Error: ${e.message}`, data: [], source: 'codebase' });
    }
  },
});

export const findPreprocessFunctionsTool = (rootDir: string): ToolDefinition => ({
  name: 'find_preprocess_functions',
  description: 'Static PHP scan for OWNER_preprocess_HOOK in modules/themes. Use when bootstrap is unavailable or you need a full filesystem preprocess inventory. Do NOT use for active theme-registry preprocess order (→ drupal-render-theming:find_preprocess_chain).',
  inputSchema: {
    hook: z.string().optional().describe('Substring matched anywhere in the full function name. Examples: node, page, field.'),
    theme: z.string().optional().describe('Owner name prefix (module or theme machine_name). Matches functions whose name starts with "<theme>_". Examples: olivero, my_module.'),
  } as any,
  handler: async (args) => {
    try {
      const { preprocess } = getInstances(rootDir);
      const data = await preprocess.findFunctions(args.hook as string, args.theme as string);
      return buildEnvelope({
        summary: `Found ${data.length} matching preprocess functions.`,
        data,
        source: 'codebase',
      });
    } catch (e: any) {
      return buildEnvelope({ summary: `Error: ${e.message}`, data: [], source: 'codebase' });
    }
  },
});

export const findDrushCommandsTool = (rootDir: string): ToolDefinition => ({
  name: 'find_drush_commands',
  description: 'Find Drush command provider classes via static PHP scan. Returns command_name (echoes arg, or "unknown (static analysis limitation)" when omitted), class, file_path, confidence (always 0.7 — heuristic only). command_name filters by raw content substring or class name substring.',
  inputSchema: {
    command_name: z.string().optional().describe('Substring to search inside class file content or class name (heuristic). Omit to list all Drush command provider classes.'),
  } as any,
  handler: async (args) => {
    try {
      const { drush } = getInstances(rootDir);
      const data = await drush.findCommands(args.command_name as string);
      return buildEnvelope({
        summary: `Found ${data.length} drush command providers.`,
        data,
        source: 'codebase',
      });
    } catch (e: any) {
      return buildEnvelope({ summary: `Error: ${e.message}`, data: [], source: 'codebase' });
    }
  },
});

export const traceRuntimeToCodeTool = (rootDir: string): ToolDefinition => ({
  name: 'trace_runtime_to_code',
  description: 'Resolve ONE runtime symbol (route|service|hook|preprocess|plugin|form_class) to ranked DEFINING code locations. Use when the symbol kind is known and you need the defining path. Do NOT use for who-references/blast-radius (→ trace_code_references) or live existence checks (→ drupal-runtime-inspect).',
  inputSchema: {
    domain: z.enum(['route', 'service', 'hook', 'preprocess', 'plugin', 'form_class']).describe(
      'Symbol kind: ' +
      'route = exact route name (→ find_controller_handlers); ' +
      'service = exact service ID (→ find_service_definitions); ' +
      'hook = hook suffix without hook_ prefix (→ find_hook_implementations); ' +
      'preprocess = hook substring (→ find_preprocess_functions); ' +
      'plugin = plugin_id string, secondary_identifier = plugin_type fragment (→ find_plugin_classes); ' +
      'form_class = exact short class name (→ find_form_classes).'
    ),
    identifier: z.string().describe('Primary symbol value. Examples: entity.node.canonical (route), entity_type.manager (service), node_insert (hook), my_block (plugin), NodeTypeForm (form_class).'),
    secondary_identifier: z.string().optional().describe('plugin domain: plugin_type fragment. preprocess domain: owner/theme name prefix (passed as themeName filter).'),
    limit: z.number().default(5).describe('Max ranked results. Integer, default 5.'),
  } as any,
  handler: async (args) => {
    try {
      const { runtimeTrace } = getInstances(rootDir);
      const data = await runtimeTrace.trace(args.domain as string, args.identifier as string, args.secondary_identifier as string, args.limit as number);
      return buildEnvelope({
        summary: `Resolved ${args.domain}: [${args.identifier}] to ${data.length} ranked locations.`,
        data,
        source: 'codebase',
      });
    } catch (e: any) {
      return buildEnvelope({ summary: `Error: ${e.message}`, data: [], source: 'codebase' });
    }
  },
});

export const classifyChangesetTool = (rootDir: string): ToolDefinition => ({
  name: 'classify_changeset',
  description:
    'Classify a Git changeset into Drupal surface classes. Returns normalized ChangesetItem[] ' +
    '({ path, status, surfaces[], changed_symbols[], changed_lines[] }) suitable for passing ' +
    "verbatim as drupal-testing:select_tests_for_changeset's `changeset`, plus required/optional " +
    'specialist routes. This reports classification facts only — comparing them against the spec ' +
    "allowed/do-not-touch scope is the caller's job. Use at the start of TDD/validate pipelines on " +
    'staged/worktree/range. Do NOT use to select tests (→ select_tests_for_changeset) or to produce ' +
    'reference edges (→ trace_code_references).',
  inputSchema: {
    mode: z.enum(['staged', 'worktree', 'range']).default('worktree').describe(
      'staged = git diff --cached; worktree = unstaged working tree + untracked; range = base..head diff.',
    ),
    base: z.string().optional().describe('Base ref for range mode (e.g. origin/main). Required when mode=range.'),
    head: z.string().optional().describe('Head ref for range mode. Defaults to the working tree when omitted.'),
  } as any,
  handler: async (args) => {
    try {
      const mode = (args.mode as ClassifyMode) ?? 'worktree';
      const changes = await collectChangeset(rootDir, mode, args.base as string, args.head as string);
      const items = await buildChangesetItems(rootDir, changes);
      const specialist_routes = deriveSpecialistRoutes(items);
      const surfaces = [...new Set(items.flatMap((item) => item.surfaces))].sort();
      return buildEnvelope({
        summary: `Classified ${items.length} changed path(s) into ${surfaces.length} surface class(es).`,
        data: [
          {
            mode,
            base: args.base ?? null,
            head: args.head ?? null,
            item_count: items.length,
            surfaces,
            items,
            specialist_routes,
          },
        ],
        source: 'codebase',
      });
    } catch (e: any) {
      return buildEnvelope({ summary: `Error: ${e.message}`, data: [], source: 'codebase' });
    }
  },
});

export const traceCodeReferencesTool = (rootDir: string): ToolDefinition => ({
  name: 'trace_code_references',
  description:
    'Deterministically trace blast-radius reference edges for supported targets (PHP hook names, ' +
    'service IDs, route names, config keys, template files, library ids, SDC ids, migration ids). ' +
    'Returns ReferenceEdge[] ({ source, target, edge_type, confidence, evidence }) suitable for ' +
    "passing as drupal-testing:select_tests_for_changeset's `reference_edges`, plus unsupported " +
    'dynamic references and bounded-coverage warnings. It never claims a complete dependency graph. ' +
    'Use before delete/rename and as evidence for select_tests_for_changeset. Do NOT use for ' +
    'call-graph paths between PHP symbols in the vector index (→ local-memory-search:trace_path) or ' +
    'config dependency graphs in active storage (→ trace_config_dependencies).',
  inputSchema: {
    targets: z.array(z.string().min(1)).min(1).describe(
      'Identifiers/paths to trace references TO. Examples: "node_insert" (hook), "entity_type.manager" ' +
      '(service), "entity.node.canonical" (route), "system.site" (config), "node.html.twig" (template), ' +
      '"mymodule/global-styling" (library), "mymodule:card" (SDC).',
    ),
    max_edges_per_target: z.number().int().min(1).max(200).optional().default(40).describe('Bound on edges per target. Default 40.'),
  } as any,
  handler: async (args) => {
    try {
      const result = await traceReferences(rootDir, args.targets as string[], {
        maxEdgesPerTarget: args.max_edges_per_target as number,
      });
      return buildEnvelope({
        summary: `Traced ${result.edges.length} reference edge(s) across ${(args.targets as string[]).length} target(s).`,
        data: [result],
        source: 'codebase',
        warnings: result.coverage_warnings,
      });
    } catch (e: any) {
      return buildEnvelope({ summary: `Error: ${e.message}`, data: [], source: 'codebase' });
    }
  },
});

export const summarizeCodeInventoryTool = (rootDir: string): ToolDefinition => ({
  name: 'summarize_code_inventory',
  description: 'Return custom module count/names plus service and route totals. Use for initial codebase orientation.',
  inputSchema: {} as any,
  handler: async (args) => {
    try {
      const { modules, services, controllers } = getInstances(rootDir);
      const customMods = await modules.listCustomModules();
      const allServices = await services.findDefinitions();
      const allRoutes = await controllers.findHandlers();

      const data = {
        custom_modules: customMods.length,
        custom_list: customMods.map(m => m.machine_name),
        total_services_found: allServices.length,
        total_routes_found: allRoutes.length,
        drupal_version: 'Unknown (Static Analysis)',
        method: 'filesystem_fallback'
      };

      return buildEnvelope({
        summary: `Codebase Inventory: ${data.custom_modules} custom modules detected.`,
        data: [data],
        source: 'codebase',
      });
    } catch (e: any) {
      return buildEnvelope({ summary: `Error: ${e.message}`, data: [], source: 'codebase' });
    }
  },
});
