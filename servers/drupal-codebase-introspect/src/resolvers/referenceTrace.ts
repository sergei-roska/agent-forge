import { searchFiles, type SearchResult } from '@agent-forge/filesystem-index';

/**
 * ReferenceEdge mirrors the fixed contract consumed by
 * `drupal-testing:select_tests_for_changeset`
 * (servers/drupal-testing/src/contracts/types.ts). Do not add or rename fields.
 */
export interface ReferenceEdge {
  source: string;
  target: string;
  edge_type: string;
  confidence?: number;
  evidence?: string;
}

export type TargetKind =
  | 'hook'
  | 'service'
  | 'route'
  | 'config'
  | 'service_or_route_or_config'
  | 'template'
  | 'library'
  | 'sdc'
  | 'migration'
  | 'unknown';

const DEFAULT_EXCLUDES = ['vendor/*', 'node_modules/*', 'core/*', '.git/*'];

export interface TraceResult {
  edges: ReferenceEdge[];
  resolved_targets: Array<{ target: string; kind: TargetKind; edge_count: number }>;
  unsupported_dynamic_references: ReferenceEdge[];
  coverage_warnings: string[];
}

/** Heuristically classify a caller-supplied target identifier. */
export function detectKind(target: string): TargetKind {
  if (target.endsWith('.html.twig') || target.endsWith('.twig')) return 'template';
  if (/^[a-z0-9_]+:[a-z0-9_-]+$/.test(target)) return 'sdc';
  if (/^[a-z0-9_]+\/[a-z0-9_.-]+$/.test(target)) return 'library';
  if (/^migrate_plus\.migration\./.test(target) || /^migration\./.test(target)) return 'migration';
  if (/^[a-z0-9_]+(\.[a-z0-9_]+)+$/.test(target)) return 'service_or_route_or_config';
  if (/^[a-z0-9_]+$/.test(target)) return 'hook';
  return 'unknown';
}

async function search(
  rootDir: string,
  pattern: RegExp,
  include: string[],
  limit = 40,
): Promise<SearchResult[]> {
  return searchFiles(pattern, {
    rootDir,
    include,
    exclude: DEFAULT_EXCLUDES,
    limit,
  });
}

function esc(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Trace deterministic blast-radius reference edges for the supplied targets. Every edge
 * carries evidence, source location, and confidence. Dynamic references (variable service
 * IDs, computed routes, etc.) are reported separately as unsupported rather than being
 * silently claimed as a complete dependency graph.
 */
export async function traceReferences(
  rootDir: string,
  targets: string[],
  options: { maxEdgesPerTarget?: number } = {},
): Promise<TraceResult> {
  const maxEdges = options.maxEdgesPerTarget ?? 40;
  const edges: ReferenceEdge[] = [];
  const resolved: TraceResult['resolved_targets'] = [];
  const unsupported: ReferenceEdge[] = [];
  const warnings: string[] = [];

  const add = (results: SearchResult[], target: string, edge_type: string, confidence: number) => {
    for (const r of results) {
      edges.push({
        source: r.file,
        target,
        edge_type,
        confidence,
        evidence: `${r.file}:${r.line} ${r.content}`.slice(0, 240),
      });
    }
  };

  for (const target of targets) {
    const before = edges.length;
    const rawKind = detectKind(target);

    if (rawKind === 'template') {
      const base = target.split('/').pop()!.replace(/\.html\.twig$|\.twig$/,'');
      add(await search(rootDir, new RegExp(`(include|extends|embed)\\(?['"][^'"]*${esc(base)}`, 'g'), ['*.twig'], maxEdges), target, 'template_use', 0.6);
      add(await search(rootDir, new RegExp(`['"]${esc(base)}['"]`, 'g'), ['*.php', '*.module', '*.theme'], maxEdges), target, 'theme_hook_reference', 0.5);
      resolved.push({ target, kind: 'template', edge_count: edges.length - before });
      continue;
    }

    if (rawKind === 'sdc') {
      add(await search(rootDir, new RegExp(`(include|embed)\\(?['"]${esc(target)}['"]`, 'g'), ['*.twig'], maxEdges), target, 'sdc_embed', 0.7);
      resolved.push({ target, kind: 'sdc', edge_count: edges.length - before });
      continue;
    }

    if (rawKind === 'library') {
      add(await search(rootDir, new RegExp(`attach_library\\(['"]${esc(target)}['"]\\)`, 'g'), ['*.twig', '*.php', '*.module', '*.theme'], maxEdges), target, 'library_attach', 0.8);
      add(await search(rootDir, new RegExp(esc(target), 'g'), ['*.libraries.yml', '*.info.yml'], maxEdges), target, 'library_declaration', 0.6);
      resolved.push({ target, kind: 'library', edge_count: edges.length - before });
      continue;
    }

    if (rawKind === 'migration') {
      add(await search(rootDir, new RegExp(esc(target), 'g'), ['*.yml'], maxEdges), target, 'migration_reference', 0.6);
      resolved.push({ target, kind: 'migration', edge_count: edges.length - before });
      continue;
    }

    if (rawKind === 'hook') {
      // Hook implementations: MODULE_target( in .module/.inc/.install/.theme
      add(await search(rootDir, new RegExp(`function\\s+\\w+_${esc(target)}\\s*\\(`, 'g'), ['*.module', '*.inc', '*.install', '*.theme', '*.php'], maxEdges), target, 'hook_impl', 0.7);
      resolved.push({ target, kind: 'hook', edge_count: edges.length - before });
      continue;
    }

    if (rawKind === 'service_or_route_or_config') {
      // Service usage.
      add(await search(rootDir, new RegExp(`@${esc(target)}\\b`, 'g'), ['*.services.yml', '*.yml'], maxEdges), target, 'service_argument', 0.8);
      add(await search(rootDir, new RegExp(`(->get|service)\\(['"]${esc(target)}['"]\\)`, 'g'), ['*.php', '*.module', '*.inc'], maxEdges), target, 'service_get', 0.7);
      // Route usage.
      add(await search(rootDir, new RegExp(`(fromRoute|toUrl|Url::fromRoute)\\(['"]${esc(target)}['"]`, 'g'), ['*.php', '*.module', '*.inc'], maxEdges), target, 'route_reference', 0.7);
      add(await search(rootDir, new RegExp(`(path|url)\\(['"]${esc(target)}['"]`, 'g'), ['*.twig'], maxEdges), target, 'route_reference', 0.6);
      // Config read.
      add(await search(rootDir, new RegExp(`config\\(['"]${esc(target)}['"]\\)|->get\\(['"]${esc(target)}['"]\\)`, 'g'), ['*.php', '*.module', '*.inc'], maxEdges), target, 'config_read', 0.6);
      resolved.push({
        target,
        kind: (edges.length - before) > 0 ? 'service' : 'unknown',
        edge_count: edges.length - before,
      });
      // Note the ambiguity as a coverage limitation.
      warnings.push(`Target '${target}' is dotted and was traced as service/route/config by pattern; disambiguate by kind for higher confidence.`);
      continue;
    }

    warnings.push(`Target '${target}' could not be classified into a supported reference kind; no edges traced.`);
    resolved.push({ target, kind: 'unknown', edge_count: 0 });
  }

  // Any low-confidence or dynamic edge is surfaced separately so callers do not treat the
  // trace as a complete dependency graph.
  for (const edge of edges) {
    if ((edge.confidence ?? 1) < 0.6) {
      unsupported.push(edge);
    }
  }
  warnings.push(
    'Static tracing cannot resolve dynamic references (variable service IDs, computed routes, plugin derivatives, runtime theme hooks). Treat results as bounded, not exhaustive.',
  );

  return {
    edges,
    resolved_targets: resolved,
    unsupported_dynamic_references: unsupported,
    coverage_warnings: warnings,
  };
}
